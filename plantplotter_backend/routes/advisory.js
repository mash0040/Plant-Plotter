const express = require('express');
const router = express.Router();
const db = require('../config/db');
const verifyToken = require('../middleware/verifyToken');
const { validateRecordIds } = require('../utils/recordIdValidation');
const { sendDatabaseAwareErrorResponse } = require('../utils/databaseAvailability');
const { sendErrorResponse } = require('../utils/apiErrorResponse');

// GET /api/advice/garden/:gardenId - Get advice for a specific garden
router.get('/advice/garden/:gardenId', verifyToken, validateRecordIds, async (req, res) => {
  const { gardenId } = req.params;

  try {
    // Verify garden belongs to user
    const { rows: garden } = await db.query(
      'SELECT id FROM gardens WHERE id = $1 AND user_id = $2',
      [gardenId, req.user.id]
    );

    if (garden.length === 0) {
      return sendErrorResponse(res, 404, 'Garden not found', {
        code: 'GARDEN_NOT_FOUND'
      });
    }

    // Get all plants in the garden with their details from plant_library
    const { rows: gardenPlants } = await db.query(`
      SELECT
        pi.plant_name,
        pi.plant_category,
        pl.companion_plants,
        pl.avoid_plants,
        pl.name as library_name
      FROM planted_items pi
      LEFT JOIN plant_library pl ON lower(pi.plant_name) = lower(pl.name)
      WHERE pi.garden_id = $1
    `, [gardenId]);

    if (gardenPlants.length === 0) {
      return res.json({
        message: 'No plants found in this garden',
        tips: [],
        warnings: [],
        relationships: []
      });
    }

    const tips = [];
    const warnings = [];
    const relationships = [];

    // Process each plant in the garden
    for (const plant of gardenPlants) {
      const plantName = plant.plant_name || plant.library_name;

      if (!plantName) continue;

      // Parse companion plants (JSON arrays)
      const companions = plant.companion_plants ?? [];

      const avoidPlants = plant.avoid_plants ?? [];

      // Get list of all plant names in this garden for comparison
      const gardenPlantNames = gardenPlants.map(p =>
        (p.plant_name || p.library_name).toLowerCase()
      );

      // Find companion matches in the garden
      companions.forEach(companion => {
        const companionLower = companion.toLowerCase();
        if (gardenPlantNames.includes(companionLower)) {
          tips.push({
            plant: capitalize(plantName),
            companion: capitalize(companion),
            relationship: 'beneficial'
          });
        }
      });

      // Find incompatible matches in the garden
      avoidPlants.forEach(avoid => {
        const avoidLower = avoid.toLowerCase();
        if (gardenPlantNames.includes(avoidLower)) {
          warnings.push({
            plant: capitalize(plantName),
            incompatible: capitalize(avoid),
            reason: 'These plants should not be grown together'
          });
        }
      });

      // Build relationship data
      relationships.push({
        plant: capitalize(plantName),
        companions: companions.map(capitalize),
        avoid: avoidPlants.map(capitalize),
        category: plant.plant_category
      });
    }

    res.json({
      plantCount: gardenPlants.length,
      tips,
      warnings,
      relationships
    });

  } catch (err) {
    console.error('Error generating advisory:', err.code);
    sendDatabaseAwareErrorResponse(res, err, {
      error: 'Failed to generate planting advice'
    });
  }
});

// GET /api/advice/plant/:plantId - Get companion info for a specific plant
router.get('/advice/plant/:plantId', verifyToken, async (req, res) => {
  try {
    const { rows: plant } = await db.query(`
      SELECT
        name,
        companion_plants,
        avoid_plants,
        category,
        description
      FROM plant_library
      WHERE id = $1
    `, [req.params.plantId]);

    if (plant.length === 0) {
      return sendErrorResponse(res, 404, 'Plant not found', {
        code: 'PLANT_NOT_FOUND'
      });
    }

    const plantData = plant[0];

    const companions = plantData.companion_plants ?? [];

    const avoidPlants = plantData.avoid_plants ?? [];

    res.json({
      plant: plantData.name,
      category: plantData.category,
      description: plantData.description,
      companions: companions,
      avoid: avoidPlants
    });

  } catch (error) {
    console.error('Error fetching plant companions:', error.code);
    sendDatabaseAwareErrorResponse(res, error, { error: 'Failed to fetch companion data' });
  }
});

// GET /api/advice/suggestions/:plantName - Get planting suggestions for a plant
router.get('/advice/suggestions/:plantName', verifyToken, async (req, res) => {
  const plantName = req.params.plantName;

  try {
    // Get the plant's companion data
    const { rows: plant } = await db.query(`
      SELECT
        name,
        companion_plants,
        avoid_plants,
        category
      FROM plant_library
      WHERE name ILIKE $1 OR lower(name) = lower($2)
    `, [`%${plantName}%`, plantName]);

    if (plant.length === 0) {
      return res.json({
        message: 'Plant not found in library',
        suggestions: []
      });
    }

    const plantData = plant[0];
    const companions = plantData.companion_plants ?? [];

    // Get details for each companion plant
    const suggestions = [];

    for (const companion of companions) {
      const { rows: companionData } = await db.query(`
        SELECT name, category, description, emoji
        FROM plant_library
        WHERE name ILIKE $1
        LIMIT 1
      `, [`%${companion}%`]);

      if (companionData.length > 0) {
        suggestions.push({
          name: companionData[0].name,
          category: companionData[0].category,
          description: companionData[0].description,
          emoji: companionData[0].emoji,
          relationship: 'beneficial companion'
        });
      } else {
        // If not found in library, still include the name
        suggestions.push({
          name: companion,
          category: 'Unknown',
          description: 'Beneficial companion plant',
          emoji: '🌱',
          relationship: 'beneficial companion'
        });
      }
    }

    res.json({
      plant: plantData.name,
      category: plantData.category,
      suggestions
    });

  } catch (error) {
    console.error('Error fetching companion suggestions:', error.code);
    sendDatabaseAwareErrorResponse(res, error, { error: 'Failed to fetch suggestions' });
  }
});

// Capitalize helper function
function capitalize(str) {
  if (!str) return '';
  return str.charAt(0).toUpperCase() + str.slice(1).toLowerCase();
}

module.exports = router;
