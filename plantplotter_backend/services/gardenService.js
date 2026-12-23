const { transaction } = require('../utils/transaction');
const db = require('../config/db.js');
const { withDemoProtection } = require('../utils/demoDataProtection');
const {
  buildCompletePlantData,
  buildSinglePlantData,
  transformCreatedGarden,
  transformDetailedGarden,
  transformGardenForList,
  transformGardenSummary,
  transformPlantedItem,
  transformUpdatedGarden
} = require('../utils/gardenTransformers');

const GARDEN_FIELDS = `
  g.id,
  g.demo_showcase_key,
  g.name,
  g.description,
  g.width,
  g.height,
  g.soil_type,
  g.location,
  g.status,
  g.created_at,
  g.updated_at
`;

const PLANTED_ITEM_FIELDS = `
  pi.id,
  pi.garden_id,
  pi.plant_id,
  pi.plant_name,
  pi.plant_emoji,
  pi.plant_size,
  pi.plant_category,
  pi.x_position,
  pi.y_position,
  pi.planted_date,
  pi.notes,
  pi.created_at,
  pi.updated_at
`;

const groupPlantsByGardenId = (plantedItems = []) => {
  const plantsByGarden = {};

  plantedItems.forEach((plant) => {
    if (!plantsByGarden[plant.garden_id]) {
      plantsByGarden[plant.garden_id] = [];
    }
    plantsByGarden[plant.garden_id].push(plant);
  });

  return plantsByGarden;
};

const getGardensForUser = async (userId) => {
  const { rows: gardens } = await db.query(
    `SELECT ${GARDEN_FIELDS}
     FROM gardens g
     WHERE g.user_id = $1
     ORDER BY g.updated_at DESC`,
    [userId]
  );

  if (gardens.length === 0) {
    return [];
  }

  const gardenIds = gardens.map((garden) => garden.id);
  const { rows: allPlantedItems } = await db.query(
    `SELECT ${PLANTED_ITEM_FIELDS}
     FROM planted_items pi
     WHERE pi.garden_id = ANY($1::integer[])
     ORDER BY pi.garden_id, pi.created_at DESC`,
    [gardenIds]
  );

  const plantsByGarden = groupPlantsByGardenId(allPlantedItems);
  const decorated = await withDemoProtection(gardens, userId);
  return decorated.map((garden) => transformGardenForList(garden, plantsByGarden[garden.id] || []));
};

const getGardenSummariesForUser = async (userId) => {
  const { rows: gardens } = await db.query(
    `SELECT
      ${GARDEN_FIELDS},
      COUNT(pi.id) AS plant_count
     FROM gardens g
     LEFT JOIN planted_items pi ON pi.garden_id = g.id
     WHERE g.user_id = $1
     GROUP BY
      g.id,
      g.demo_showcase_key,
      g.name,
      g.description,
      g.width,
      g.height,
      g.soil_type,
      g.location,
      g.status,
      g.created_at,
      g.updated_at
     ORDER BY g.updated_at DESC`,
    [userId]
  );

  return (await withDemoProtection(gardens, userId)).map(transformGardenSummary);
};

const findGardenForUser = async (gardenId, userId) => {
  const { rows: gardens } = await db.query(
    `SELECT ${GARDEN_FIELDS}
     FROM gardens g
     WHERE g.id = $1 AND g.user_id = $2`,
    [gardenId, userId]
  );

  return gardens[0] ? withDemoProtection(gardens[0], userId) : null;
};

const getPlantedItemsForGarden = async (gardenId) => {
  const { rows: plantedItems } = await db.query(
    `SELECT ${PLANTED_ITEM_FIELDS}
     FROM planted_items pi
     WHERE pi.garden_id = $1
     ORDER BY pi.created_at DESC`,
    [gardenId]
  );

  return plantedItems;
};

const getDetailedGardenForUser = async (gardenId, userId) => {
  const garden = await findGardenForUser(gardenId, userId);
  if (!garden) return null;

  const plantedItems = await getPlantedItemsForGarden(gardenId);
  return transformDetailedGarden(garden, plantedItems);
};

const getTransformedPlantedItemsForGarden = async (gardenId, userId) => {
  const garden = await findGardenForUser(gardenId, userId);
  if (!garden) return null;

  const plantedItems = await getPlantedItemsForGarden(gardenId);
  return plantedItems.map(transformPlantedItem);
};

const createGardenForUser = async (userId, gardenData) => {
  const result = await db.query(
    `INSERT INTO gardens
     (user_id, name, description, width, height, grid_size, soil_type, location, status, plant_count, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW(), NOW()) RETURNING id`,
    [
      userId,
      gardenData.name,
      gardenData.description,
      gardenData.width,
      gardenData.height,
      40,
      gardenData.soil_type,
      gardenData.location,
      gardenData.status,
      0
    ]
  );

  const { rows: newGarden } = await db.query(
    'SELECT * FROM gardens WHERE id = $1 AND user_id = $2',
    [result.rows[0].id, userId]
  );

  return transformCreatedGarden(await withDemoProtection(newGarden[0], userId));
};

const updateGardenMetadata = async (gardenId, userId, gardenData, connection = db) => {
  await connection.query(
    `UPDATE gardens
     SET name = $1, description = $2, width = $3, height = $4,
         soil_type = $5, location = $6, status = $7, updated_at = NOW()
     WHERE id = $8 AND user_id = $9`,
    [
      gardenData.name,
      gardenData.description,
      gardenData.width,
      gardenData.height,
      gardenData.soil_type,
      gardenData.location,
      gardenData.status,
      gardenId,
      userId
    ]
  );
};

const updateGardenForUser = async (gardenId, userId, gardenData) => {
  const existingGarden = await findGardenForUser(gardenId, userId);
  if (!existingGarden) return null;

  await updateGardenMetadata(gardenId, userId, gardenData);

  const { rows: updatedGarden } = await db.query(
    'SELECT * FROM gardens WHERE id = $1 AND user_id = $2',
    [gardenId, userId]
  );

  return transformUpdatedGarden(await withDemoProtection(updatedGarden[0], userId));
};

const insertPlantedItem = async (plantData, connection = db) => {
  const result = await connection.query(
    `INSERT INTO planted_items
     (garden_id, plant_id, plant_name, plant_emoji, plant_size, plant_category, x_position, y_position, planted_date, notes, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW(), NOW()) RETURNING id`,
    [
      plantData.garden_id,
      plantData.plant_id,
      plantData.plant_name,
      plantData.plant_emoji,
      plantData.plant_size,
      plantData.plant_category,
      plantData.x_position,
      plantData.y_position,
      plantData.planted_date,
      plantData.notes
    ]
  );

  return result;
};

const saveGardenContents = async (gardenId, userId, plantedItems, gardenData) => {
  return transaction(db, async (connection, rollback) => {
    // Serialize replacements for this garden, including an initially empty layout.
    const { rows: gardens } = await connection.query(
      'SELECT id FROM gardens WHERE id = $1 AND user_id = $2 FOR UPDATE',
      [gardenId, userId]
    );
    if (gardens.length === 0) {
      return rollback(null);
    }

    if (gardenData) {
      await updateGardenMetadata(gardenId, userId, gardenData, connection);
    }

    await connection.query(
      'DELETE FROM planted_items WHERE garden_id = $1',
      [gardenId]
    );

    for (const plant of plantedItems) {
      const safePlant = buildCompletePlantData(gardenId, plant);
      await insertPlantedItem(safePlant, connection);
    }

    const result = {
      message: 'Plants saved successfully',
      plantsAdded: plantedItems.length,
      totalPlants: plantedItems.length
    };
    if (gardenData) {
      const { rows: updatedGardens } = await connection.query(
        'SELECT * FROM gardens WHERE id = $1 AND user_id = $2',
        [gardenId, userId]
      );
      const garden = await withDemoProtection(updatedGardens[0], userId, connection);
      result.garden = transformUpdatedGarden({ ...garden, plant_count: plantedItems.length });
      result.message = 'Garden layout saved successfully';
    }

    return result;
  });
};

const replacePlantedItemsForGarden = (gardenId, userId, plantedItems = []) => (
  saveGardenContents(gardenId, userId, plantedItems)
);

const savePlannerForUser = (gardenId, userId, gardenData, plantedItems) => (
  saveGardenContents(gardenId, userId, plantedItems, gardenData)
);

const clearPlantedItemsForGarden = async (gardenId, userId) => {
  const garden = await findGardenForUser(gardenId, userId);
  if (!garden) return null;

  const result = await db.query(
    'DELETE FROM planted_items WHERE garden_id = $1',
    [gardenId]
  );

  return {
    message: 'Plants cleared successfully',
    deletedCount: result.rowCount
  };
};

const deleteGardenForUser = async (gardenId, userId) => {
  return transaction(db, async (connection, rollback) => {
    // Share the planner replacement lock so saves and deletion cannot interleave.
    const { rows: gardens } = await connection.query(
      'SELECT id FROM gardens WHERE id = $1 AND user_id = $2 FOR UPDATE',
      [gardenId, userId]
    );
    if (gardens.length === 0) {
      return rollback(null);
    }

    // Lock the current rows to keep the reported count accurate during plant edits.
    const { rows: plantedItems } = await connection.query(
      'SELECT id FROM planted_items WHERE garden_id = $1 FOR UPDATE',
      [gardenId]
    );
    // Existing foreign keys cascade to planted items, tasks, and activities.
    const gardenDeleteResult = await connection.query(
      'DELETE FROM gardens WHERE id = $1 AND user_id = $2',
      [gardenId, userId]
    );
    if (gardenDeleteResult.rowCount === 0) {
      return rollback(null);
    }

    return {
      message: 'Garden deleted successfully',
      deletedPlants: plantedItems.length
    };
  });
};

const addPlantToGarden = async (gardenId, userId, plantData) => {
  const garden = await findGardenForUser(gardenId, userId);
  if (!garden) return null;

  const safePlant = buildSinglePlantData(gardenId, plantData);
  const result = await insertPlantedItem(safePlant);
  const { rows: newPlant } = await db.query(
    'SELECT * FROM planted_items WHERE id = $1 AND garden_id = $2',
    [result.rows[0].id, gardenId]
  );

  if (newPlant.length === 0) {
    return { createdButMissing: true };
  }

  return transformPlantedItem(newPlant[0]);
};

const updatePlantInGarden = async (gardenId, plantId, userId, plantData) => {
  const garden = await findGardenForUser(gardenId, userId);
  if (!garden) return { gardenFound: false, plant: null };

  const result = await db.query(
    `UPDATE planted_items
     SET plant_name = $1, plant_emoji = $2, plant_size = $3, plant_category = $4, x_position = $5, y_position = $6, notes = $7, updated_at = NOW()
     WHERE id = $8 AND garden_id = $9`,
    [
      plantData.plant_name,
      plantData.plant_emoji,
      plantData.plant_size,
      plantData.plant_category,
      plantData.x_position,
      plantData.y_position,
      plantData.notes,
      plantId,
      gardenId
    ]
  );

  if (result.rowCount === 0) {
    return { gardenFound: true, plant: null };
  }

  const { rows: updatedPlant } = await db.query(
    'SELECT * FROM planted_items WHERE id = $1 AND garden_id = $2',
    [plantId, gardenId]
  );

  return {
    gardenFound: true,
    plant: transformPlantedItem(updatedPlant[0])
  };
};

const removePlantFromGarden = async (gardenId, plantId, userId) => {
  const garden = await findGardenForUser(gardenId, userId);
  if (!garden) return { gardenFound: false, removed: false };

  const result = await db.query(
    'DELETE FROM planted_items WHERE id = $1 AND garden_id = $2',
    [plantId, gardenId]
  );

  return {
    gardenFound: true,
    removed: result.rowCount > 0
  };
};

module.exports = {
  addPlantToGarden,
  clearPlantedItemsForGarden,
  createGardenForUser,
  deleteGardenForUser,
  getDetailedGardenForUser,
  getGardenSummariesForUser,
  getGardensForUser,
  getTransformedPlantedItemsForGarden,
  removePlantFromGarden,
  replacePlantedItemsForGarden,
  savePlannerForUser,
  updateGardenForUser,
  updatePlantInGarden
};
