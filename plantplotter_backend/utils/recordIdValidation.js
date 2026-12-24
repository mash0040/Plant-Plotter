const { sendErrorResponse } = require('./apiErrorResponse');

// Generated record IDs use PostgreSQL INTEGER. Catalogue IDs are text.
const isRecordId = value => {
  if (typeof value === 'string' && /^[0-9]+$/.test(value)) value = Number(value);
  return Number.isInteger(value) && value > 0 && value <= 2147483647;
};

const rejectId = (res, field, message) => sendErrorResponse(res, 400, message, {
  code: 'VALIDATION_ERROR', errors: { [field]: message }
});

// Use only on routes where every path parameter identifies a numeric record.
const validateRecordIds = (req, res, next) => {
  for (const [field, value] of Object.entries(req.params)) {
    if (!isRecordId(value)) return rejectId(res, field, 'Invalid record ID.');
  }
  next();
};

const validateGardenFilter = (req, res, next) => {
  const { gardenId } = req.query;
  if (gardenId !== undefined && !isRecordId(gardenId)) {
    return rejectId(res, 'gardenId', 'Select a valid garden.');
  }
  next();
};

module.exports = { isRecordId, validateRecordIds, validateGardenFilter };
