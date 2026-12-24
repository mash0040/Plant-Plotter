const { transaction } = require('../utils/transaction');
const express = require('express');
const router = express.Router();
const db = require('../config/db');
const verifyToken = require('../middleware/verifyToken');
const { validateRecordIds, validateGardenFilter } = require('../utils/recordIdValidation');
const { withDemoProtection, requireDeletableDemoRecord } = require('../utils/demoDataProtection');
const { sendDatabaseAwareErrorResponse } = require('../utils/databaseAvailability');
const { sendErrorResponse } = require('../utils/apiErrorResponse');
const { getTaskFieldErrors } = require('../utils/taskValidation');
const {
  getNextOccurrenceDate,
  shouldScheduleNextOccurrence,
  validateTaskRecurrence
} = require('../utils/taskRecurrence');

// Keep in sync with the task editor's native maxlength (UTF-16 code units).
const TASK_NOTES_MAX_LENGTH = 2000;
const getNotesError = notes => {
  if (notes === undefined || notes === null) return null;
  if (typeof notes !== 'string') return 'Notes must be text.';
  return notes.length > TASK_NOTES_MAX_LENGTH ? 'Notes must be 2,000 characters or fewer.' : null;
};

// GET /api/tasks
router.get('/', verifyToken, validateGardenFilter, async (req, res) => {
  try {
    const { gardenId } = req.query;
    let query = `
      SELECT t.*, g.name as garden_name
      FROM garden_tasks t
      LEFT JOIN gardens g ON t.garden_id = g.id
      WHERE t.user_id = $1
    `;
    const params = [req.user.id];

    if (gardenId) {
      query += ' AND t.garden_id = $2';
      params.push(gardenId);
    }

    query += ' ORDER BY t.due_date ASC';

    const { rows: tasks } = await db.query(query, params);
    res.json(await withDemoProtection(tasks, req.user.id));
  } catch (error) {
    console.error('Error fetching tasks:', error.code);
    sendDatabaseAwareErrorResponse(res, error, { error: 'Failed to fetch tasks' });
  }
});

// POST /api/tasks
router.post('/', verifyToken, async (req, res) => {
  try {
    const {
      title,
      description,
      garden_id,
      due_date,
      priority,
      plant_name,
      task_type,
      estimated_duration,
      is_recurring,
      recurring_pattern,
      notes
    } = req.body || {};

    const fieldErrors = getTaskFieldErrors({ title, garden_id, due_date, task_type }, { requireGarden: true });
    if (Object.keys(fieldErrors).length) {
      return sendErrorResponse(res, 400, Object.values(fieldErrors).join(' '), {
        code: 'VALIDATION_ERROR', errors: fieldErrors
      });
    }

    const notesError = getNotesError(notes);
    if (notesError) {
      return sendErrorResponse(res, 400, notesError, {
        code: 'VALIDATION_ERROR', errors: { notes: notesError }
      });
    }

    const recurrence = validateTaskRecurrence({
      isRecurring: is_recurring,
      recurringPattern: recurring_pattern
    });
    if (!recurrence.isValid) {
      return sendErrorResponse(res, 400, recurrence.error, {
        code: 'VALIDATION_ERROR',
        errors: { recurring_pattern: recurrence.error }
      });
    }

    // Verify garden belongs to user
    const { rows: garden } = await db.query(
      'SELECT id FROM gardens WHERE id = $1 AND user_id = $2',
      [garden_id, req.user.id]
    );

    if (garden.length === 0) {
      return sendErrorResponse(res, 404, 'Garden not found or access denied', {
        code: 'GARDEN_NOT_FOUND'
      });
    }

    const result = await db.query(
      `INSERT INTO garden_tasks (
        user_id, garden_id, title, description, due_date, priority, plant_name,
        task_type, status, estimated_duration, is_recurring, recurring_pattern,
        notes, created_at
      )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', $9, $10, $11, $12, NOW()) RETURNING id`,
      [
        req.user.id,
        garden_id,
        title,
        description || null,
        due_date,
        priority || 'medium',
        plant_name || null,
        task_type || 'maintenance',
        estimated_duration || null,
        recurrence.isRecurring,
        recurrence.recurringPattern,
        notes || null
      ]
    );

    const { rows: newTask } = await db.query(
      'SELECT * FROM garden_tasks WHERE id = $1 AND user_id = $2',
      [result.rows[0].id, req.user.id]
    );

    res.status(201).json(await withDemoProtection(newTask[0], req.user.id));
  } catch (error) {
    console.error('Error creating task:', error.code);
    sendDatabaseAwareErrorResponse(res, error, { error: 'Failed to create task' });
  }
});

// PUT edits a task; PATCH changes only its status using the stored metadata.
const updateTask = async (req, res) => {
  try {
    const statusOnly = req.method === 'PATCH';
    const {
      title,
      description,
      due_date,
      priority,
      status,
      plant_name,
      task_type,
      estimated_duration,
      is_recurring,
      recurring_pattern,
      notes
    } = req.body || {};
    const allowedStatuses = ['pending', 'completed', 'cancelled', 'overdue'];
    const fieldErrors = statusOnly ? {} : getTaskFieldErrors({ title, due_date, task_type });
    if (Object.keys(fieldErrors).length) {
      return sendErrorResponse(res, 400, Object.values(fieldErrors).join(' '), {
        code: 'VALIDATION_ERROR', errors: fieldErrors
      });
    }

    if ((statusOnly || status) && !allowedStatuses.includes(status)) {
      return sendErrorResponse(res, 400, 'Invalid task status', {
        code: 'VALIDATION_ERROR'
      });
    }

    const notesError = statusOnly ? null : getNotesError(notes);
    if (notesError) {
      return sendErrorResponse(res, 400, notesError, {
        code: 'VALIDATION_ERROR', errors: { notes: notesError }
      });
    }

    let recurrence = statusOnly ? null : validateTaskRecurrence({
      isRecurring: is_recurring,
      recurringPattern: recurring_pattern
    });
    if (recurrence && !recurrence.isValid) {
      return sendErrorResponse(res, 400, recurrence.error, {
        code: 'VALIDATION_ERROR',
        errors: { recurring_pattern: recurrence.error }
      });
    }

    const result = await transaction(db, async (connection, rollback) => {

      const { rows: existingTask } = await connection.query(
        'SELECT * FROM garden_tasks WHERE id = $1 AND user_id = $2 FOR UPDATE',
        [req.params.id, req.user.id]
      );

      if (existingTask.length === 0) {
        return rollback({ status: 404, message: 'Task not found', details: {
          code: 'TASK_NOT_FOUND'
        } });
      }

      const nextStatus = status || 'pending';
      const task = statusOnly ? existingTask[0] : {
        ...existingTask[0], title, description, due_date, priority, plant_name,
        task_type, estimated_duration,
        // Older clients may omit notes; only an explicit empty/null value clears them.
        notes: notes === undefined ? existingTask[0].notes : notes || null
      };
      if (statusOnly) {
        // Recurrence is relevant only when this transition schedules another task.
        recurrence = {
          isRecurring: task.is_recurring === true || task.is_recurring === 1,
          recurringPattern: task.recurring_pattern
        };
      }
      const shouldCreateNextOccurrence = shouldScheduleNextOccurrence({
        previousStatus: existingTask[0].status,
        nextStatus,
        isRecurring: recurrence.isRecurring
      });
      const nextOccurrenceDate = shouldCreateNextOccurrence
        ? getNextOccurrenceDate(task.due_date, recurrence.recurringPattern)
        : null;

      if (shouldCreateNextOccurrence && !nextOccurrenceDate) {
        return rollback({ status: 400, message: 'Edit this recurring task to set a valid due date and recurrence before completing it.', details: {
          code: 'VALIDATION_ERROR',
          errors: { due_date: 'Check the due date and recurrence pattern.' }
        } });
      }

      // Preserve a recorded timestamp on repeat requests, including legacy completions.
      const completedAtSql = nextStatus !== 'completed' ? 'NULL'
        : existingTask[0].status === 'completed' ? 'COALESCE(completed_at, NOW())' : 'NOW()';
      if (statusOnly) {
        await connection.query(
          `UPDATE garden_tasks SET status = $1, completed_at = ${completedAtSql}
           WHERE id = $2 AND user_id = $3`,
          [nextStatus, req.params.id, req.user.id]
        );
      } else {
        await connection.query(
          `UPDATE garden_tasks
           SET title = $1, description = $2, due_date = $3, priority = $4, status = $5,
               plant_name = $6, task_type = $7, estimated_duration = $8, is_recurring = $9,
               recurring_pattern = $10, notes = $11, completed_at = ${completedAtSql}
           WHERE id = $12 AND user_id = $13`,
          [
            title,
            description ?? null,
            due_date,
            priority || 'medium',
            nextStatus,
            plant_name ?? null,
            task_type || 'maintenance',
            estimated_duration ?? null,
            recurrence.isRecurring,
            recurrence.recurringPattern,
            task.notes ?? null,
            req.params.id,
            req.user.id
          ]
        );
      }

      if (nextOccurrenceDate) {
        await connection.query(
          `INSERT INTO garden_tasks (
            user_id, garden_id, title, description, due_date, priority, plant_name,
            task_type, status, estimated_duration, is_recurring, recurring_pattern,
            notes, created_at
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', $9, $10, $11, $12, NOW()) RETURNING id`,
          [
            req.user.id,
            existingTask[0].garden_id,
            task.title,
            task.description ?? null,
            nextOccurrenceDate,
            task.priority || 'medium',
            task.plant_name ?? null,
            task.task_type || 'maintenance',
            task.estimated_duration ?? null,
            recurrence.isRecurring,
            recurrence.recurringPattern,
            task.notes ?? null
          ]
        );
      }

      const { rows: updatedTask } = await connection.query(
        'SELECT * FROM garden_tasks WHERE id = $1 AND user_id = $2',
        [req.params.id, req.user.id]
      );

      return { task: await withDemoProtection(updatedTask[0], req.user.id, connection) };
    });
    if (!result.task) return sendErrorResponse(res, result.status, result.message, result.details);
    res.json(result.task);
  } catch (error) {
    sendDatabaseAwareErrorResponse(res, error, { error: 'Failed to update task' });
  }
};

router.put('/:id', verifyToken, validateRecordIds, updateTask);
router.patch('/:id', verifyToken, validateRecordIds, updateTask);

// DELETE /api/tasks/:id
router.delete('/:id', verifyToken, validateRecordIds, requireDeletableDemoRecord('garden_tasks'), async (req, res) => {
  try {
    const result = await db.query(
      'DELETE FROM garden_tasks WHERE id = $1 AND user_id = $2',
      [req.params.id, req.user.id]
    );

    if (result.rowCount === 0) {
      return sendErrorResponse(res, 404, 'Task not found', {
        code: 'TASK_NOT_FOUND'
      });
    }

    res.json({ message: 'Task deleted successfully' });
  } catch (error) {
    console.error('Error deleting task:', error.code);
    sendDatabaseAwareErrorResponse(res, error, { error: 'Failed to delete task' });
  }
});

module.exports = router;
