const { pool, withTransaction } = require('../db');

async function listBundles({ propertyId, activeOnly = true } = {}) {
  const { rows: bundles } = await pool.query(
    `SELECT id, code, name, discount_type, discount_value, active FROM bundles
      WHERE property_id = $1 ${activeOnly ? 'AND active = TRUE' : ''} ORDER BY name`,
    [propertyId]
  );
  return Promise.all(bundles.map((b) => attachComponents(b)));
}

async function attachComponents(bundle) {
  const { rows: components } = await pool.query(
    `SELECT bc.id, bc.component_type, bc.quantity,
            a.code AS activity_code, v.code AS variant_code,
            ri.sku AS retail_item_sku, ri.name AS retail_item_name
       FROM bundle_components bc
       LEFT JOIN activities a ON a.id = bc.activity_id
       LEFT JOIN activity_variants v ON v.id = bc.variant_id
       LEFT JOIN retail_items ri ON ri.id = bc.retail_item_id
      WHERE bc.bundle_id = $1`,
    [bundle.id]
  );
  return { ...bundle, components };
}

async function getBundleByCode(propertyId, code) {
  const { rows } = await pool.query(
    `SELECT id, code, name, discount_type, discount_value, active FROM bundles WHERE property_id = $1 AND code = $2`,
    [propertyId, code]
  );
  if (rows.length === 0) throw new Error(`Unknown bundle code: ${code}`);
  return attachComponents(rows[0]);
}

async function createBundle({ propertyId, code, name, discountType, discountValue, components }) {
  return withTransaction(async (client) => {
    const { rows } = await client.query(
      `INSERT INTO bundles (property_id, code, name, discount_type, discount_value) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [propertyId, code, name, discountType, discountValue]
    );
    const bundleId = rows[0].id;

    for (const component of components) {
      if (component.type === 'ACTIVITY') {
        const variantCode = component.variantCode || 'DEFAULT';
        const { rows: idRows } = await client.query(
          `SELECT a.id AS activity_id, v.id AS variant_id
             FROM activities a JOIN activity_variants v ON v.activity_id = a.id AND v.code = $3
            WHERE a.property_id = $1 AND a.code = $2`,
          [propertyId, component.activityCode, variantCode]
        );
        if (idRows.length === 0) throw new Error(`Unknown activity/variant: ${component.activityCode}/${variantCode}`);
        await client.query(
          `INSERT INTO bundle_components (bundle_id, component_type, activity_id, variant_id, quantity)
           VALUES ($1, 'ACTIVITY', $2, $3, $4)`,
          [bundleId, idRows[0].activity_id, idRows[0].variant_id, component.quantity || 1]
        );
      } else if (component.type === 'RETAIL_ITEM') {
        const { rows: itemRows } = await client.query(
          `SELECT id FROM retail_items WHERE property_id = $1 AND sku = $2`,
          [propertyId, component.sku]
        );
        if (itemRows.length === 0) throw new Error(`Unknown retail item SKU: ${component.sku}`);
        await client.query(
          `INSERT INTO bundle_components (bundle_id, component_type, retail_item_id, quantity)
           VALUES ($1, 'RETAIL_ITEM', $2, $3)`,
          [bundleId, itemRows[0].id, component.quantity || 1]
        );
      } else {
        throw new Error(`Unknown bundle component type: ${component.type}`);
      }
    }

    return bundleId;
  });
}

module.exports = { listBundles, getBundleByCode, createBundle };
