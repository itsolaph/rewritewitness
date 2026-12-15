/**
 * Curated real-world SQL rewrite traps, plus one Optimize & Prove case.
 *
 * Each buggy pair is designed to pass a human review but diverge on data that
 * real systems actually contain (NULL states, fan-out, empty groups, duplicate
 * payments). Each preset also ships a corrected pair that verifies as
 * equivalent over the bounded adversarial search.
 */

import type { PresetCase } from './types.js';

const CHINOOK_SCHEMA = `
CREATE TABLE Customer (
  CustomerId INTEGER PRIMARY KEY,
  FirstName VARCHAR,
  LastName VARCHAR,
  State VARCHAR
);

CREATE TABLE Invoice (
  InvoiceId INTEGER PRIMARY KEY,
  CustomerId INTEGER REFERENCES Customer(CustomerId),
  InvoiceDate TIMESTAMP,
  BillingState VARCHAR,
  Total DECIMAL(12,2)
);

CREATE TABLE InvoiceLine (
  InvoiceLineId INTEGER PRIMARY KEY,
  InvoiceId INTEGER REFERENCES Invoice(InvoiceId),
  TrackId INTEGER,
  UnitPrice DECIMAL(12,2),
  Quantity INTEGER
);

CREATE TABLE Track (
  TrackId INTEGER PRIMARY KEY,
  Name VARCHAR,
  Composer VARCHAR,
  Milliseconds INTEGER,
  UnitPrice DECIMAL(12,2)
);
`;

const SAAS_ORDERS_SCHEMA = `
CREATE TABLE customers (
  id INTEGER PRIMARY KEY,
  name VARCHAR,
  email VARCHAR
);

CREATE TABLE orders (
  id INTEGER PRIMARY KEY,
  customer_id INTEGER REFERENCES customers(id),
  status VARCHAR,
  amount DECIMAL(12,2)
);
`;

const SAAS_INVOICES_SCHEMA = `
CREATE TABLE invoices (
  id INTEGER PRIMARY KEY,
  customer_id INTEGER,
  amount DECIMAL(12,2),
  status VARCHAR
);
`;

const SAAS_PAYMENTS_SCHEMA = `
CREATE TABLE stripe_payments (
  id INTEGER PRIMARY KEY,
  customer_id INTEGER,
  amount DECIMAL(12,2),
  paid_at TIMESTAMP
);

CREATE TABLE wire_payments (
  id INTEGER PRIMARY KEY,
  customer_id INTEGER,
  amount DECIMAL(12,2),
  paid_at TIMESTAMP
);
`;

const CHINOOK_SQLITE = 'fixtures/Chinook_Sqlite.sqlite';

export const PRESETS: readonly PresetCase[] = [
  {
    id: 'chinook-not-in-null',
    title: 'NOT EXISTS rewritten as NOT IN with NULL billing states',
    description:
      'Invoice.BillingState is NULL for 202 real Chinook invoices. NOT IN over a NULL-bearing column evaluates to UNKNOWN, silently dropping those rows, while NOT EXISTS does not.',
    mode: 'verify',
    schemaDDL: CHINOOK_SCHEMA,
    originalSql: `SELECT c.CustomerId, i.InvoiceId
FROM Customer c
JOIN Invoice i ON i.CustomerId = c.CustomerId
WHERE NOT EXISTS (
  SELECT 1
  FROM Invoice x
  WHERE x.InvoiceId = i.InvoiceId
    AND x.BillingState IN ('CA', 'NY')
)`,
    rewriteSql: `SELECT c.CustomerId, i.InvoiceId
FROM Customer c
JOIN Invoice i ON i.CustomerId = c.CustomerId
WHERE i.BillingState NOT IN ('CA', 'NY')`,
    sqlitePath: CHINOOK_SQLITE,
    expectedCategory: 'NULL_THREE_VALUED_LOGIC',
    expectedDivergent: true,
    repairedOriginalSql: `SELECT c.CustomerId, i.InvoiceId
FROM Customer c
JOIN Invoice i ON i.CustomerId = c.CustomerId
WHERE NOT EXISTS (
  SELECT 1
  FROM Invoice x
  WHERE x.InvoiceId = i.InvoiceId
    AND x.BillingState IN ('CA', 'NY')
)`,
    repairedRewriteSql: `SELECT c.CustomerId, i.InvoiceId
FROM Customer c
JOIN Invoice i ON i.CustomerId = c.CustomerId
WHERE (i.BillingState IS NULL OR i.BillingState NOT IN ('CA', 'NY'))`,
    teachingPoint:
      'NULL is not a value: `x NOT IN (..., NULL)` is never TRUE. Guard with IS NULL or keep NOT EXISTS.',
  },
  {
    id: 'saas-left-join-where',
    title: 'LEFT JOIN predicate moved into WHERE',
    description:
      "Moving o.status = 'paid' from the ON clause to WHERE turns the LEFT JOIN into an inner join and silently drops customers with no paid orders.",
    mode: 'verify',
    schemaDDL: SAAS_ORDERS_SCHEMA,
    originalSql: `SELECT c.id, c.name, COUNT(o.id) AS paid_orders
FROM customers c
LEFT JOIN orders o
  ON o.customer_id = c.id
 AND o.status = 'paid'
GROUP BY c.id, c.name`,
    rewriteSql: `SELECT c.id, c.name, COUNT(o.id) AS paid_orders
FROM customers c
LEFT JOIN orders o
  ON o.customer_id = c.id
WHERE o.status = 'paid'
GROUP BY c.id, c.name`,
    sqlitePath: null,
    expectedCategory: 'EMPTY_GROUP_OR_LEFT_JOIN_DROP',
    expectedDivergent: true,
    repairedOriginalSql: `SELECT c.id, c.name, COUNT(o.id) AS paid_orders
FROM customers c
LEFT JOIN orders o
  ON o.customer_id = c.id
 AND o.status = 'paid'
GROUP BY c.id, c.name`,
    repairedRewriteSql: `SELECT c.id, c.name, COUNT(o.id) AS paid_orders
FROM customers c
LEFT JOIN orders o
  ON o.customer_id = c.id
 AND o.status = 'paid'
GROUP BY c.id, c.name`,
    teachingPoint:
      'A predicate on the right-hand table belongs in ON when the join must preserve unmatched left rows.',
  },
  {
    id: 'saas-count-star-empty',
    title: 'COUNT(*) replaces COUNT(column) on a LEFT JOIN',
    description:
      'COUNT(*) counts the synthetic NULL-extended row produced by a LEFT JOIN, so customers with zero orders report 1 instead of 0.',
    mode: 'verify',
    schemaDDL: SAAS_ORDERS_SCHEMA,
    originalSql: `SELECT c.id, c.name, COUNT(o.id) AS order_count
FROM customers c
LEFT JOIN orders o ON o.customer_id = c.id
GROUP BY c.id, c.name`,
    rewriteSql: `SELECT c.id, c.name, COUNT(*) AS order_count
FROM customers c
LEFT JOIN orders o ON o.customer_id = c.id
GROUP BY c.id, c.name`,
    sqlitePath: null,
    expectedCategory: 'AGGREGATE_NULL_MISMATCH',
    expectedDivergent: true,
    repairedOriginalSql: `SELECT c.id, c.name, COUNT(o.id) AS order_count
FROM customers c
LEFT JOIN orders o ON o.customer_id = c.id
GROUP BY c.id, c.name`,
    repairedRewriteSql: `SELECT c.id, c.name, COUNT(o.id) AS order_count
FROM customers c
LEFT JOIN orders o ON o.customer_id = c.id
GROUP BY c.id, c.name`,
    teachingPoint:
      'COUNT(*) counts rows, COUNT(col) counts non-NULL values. On an outer join they are not interchangeable.',
  },
  {
    id: 'chinook-join-fanout',
    title: 'EXISTS replaced by INNER JOIN InvoiceLine',
    description:
      'Invoice.Total is per invoice, but joining InvoiceLine duplicates each invoice once per line, multiplying reported customer revenue.',
    mode: 'verify',
    schemaDDL: CHINOOK_SCHEMA,
    originalSql: `SELECT c.CustomerId, c.FirstName, c.LastName,
       SUM(i.Total) AS total_spent
FROM Customer c
JOIN Invoice i ON i.CustomerId = c.CustomerId
WHERE EXISTS (
  SELECT 1
  FROM InvoiceLine il
  WHERE il.InvoiceId = i.InvoiceId
)
GROUP BY c.CustomerId, c.FirstName, c.LastName`,
    rewriteSql: `SELECT c.CustomerId, c.FirstName, c.LastName,
       SUM(i.Total) AS total_spent
FROM Customer c
JOIN Invoice i ON i.CustomerId = c.CustomerId
JOIN InvoiceLine il ON il.InvoiceId = i.InvoiceId
GROUP BY c.CustomerId, c.FirstName, c.LastName`,
    sqlitePath: CHINOOK_SQLITE,
    expectedCategory: 'JOIN_FANOUT_DUPLICATION',
    expectedDivergent: true,
    repairedOriginalSql: `SELECT c.CustomerId, c.FirstName, c.LastName,
       SUM(i.Total) AS total_spent
FROM Customer c
JOIN Invoice i ON i.CustomerId = c.CustomerId
WHERE EXISTS (
  SELECT 1
  FROM InvoiceLine il
  WHERE il.InvoiceId = i.InvoiceId
)
GROUP BY c.CustomerId, c.FirstName, c.LastName`,
    repairedRewriteSql: `SELECT c.CustomerId, c.FirstName, c.LastName,
       SUM(i.Total) AS total_spent
FROM Customer c
JOIN Invoice i ON i.CustomerId = c.CustomerId
JOIN (
  SELECT DISTINCT InvoiceId
  FROM InvoiceLine
) il ON il.InvoiceId = i.InvoiceId
GROUP BY c.CustomerId, c.FirstName, c.LastName`,
    teachingPoint:
      'Use EXISTS (or a DISTINCT subquery) when the join is only a filter; a raw join changes row multiplicity.',
  },
  {
    id: 'saas-avg-null-denom',
    title: 'AVG(amount) rewritten as SUM(amount) / COUNT(*)',
    description:
      'AVG ignores NULL amounts. Dividing by COUNT(*) counts them, understating the average whenever any amount is NULL.',
    mode: 'verify',
    schemaDDL: SAAS_INVOICES_SCHEMA,
    originalSql: `SELECT AVG(amount) AS avg_amount
FROM invoices
WHERE status = 'paid'`,
    rewriteSql: `SELECT SUM(amount) / COUNT(*) AS avg_amount
FROM invoices
WHERE status = 'paid'`,
    sqlitePath: null,
    expectedCategory: 'AGGREGATE_NULL_MISMATCH',
    expectedDivergent: true,
    repairedOriginalSql: `SELECT AVG(amount) AS avg_amount
FROM invoices
WHERE status = 'paid'`,
    repairedRewriteSql: `SELECT SUM(amount) / COUNT(amount) AS avg_amount
FROM invoices
WHERE status = 'paid'`,
    teachingPoint:
      'AVG(x) is SUM(x) / COUNT(x), never SUM(x) / COUNT(*), when NULLs are possible.',
  },
  {
    id: 'saas-union-bag-dup',
    title: 'UNION ALL rewritten as UNION',
    description:
      'UNION deduplicates rows. When the same legitimate payment appears in both Stripe and wire exports, the rewrite silently drops one of them.',
    mode: 'verify',
    schemaDDL: SAAS_PAYMENTS_SCHEMA,
    originalSql: `SELECT id, customer_id, amount, paid_at FROM stripe_payments
UNION ALL
SELECT id, customer_id, amount, paid_at FROM wire_payments`,
    rewriteSql: `SELECT id, customer_id, amount, paid_at FROM stripe_payments
UNION
SELECT id, customer_id, amount, paid_at FROM wire_payments`,
    sqlitePath: null,
    expectedCategory: 'BAG_DUPLICATE_MISMATCH',
    expectedDivergent: true,
    repairedOriginalSql: `SELECT id, customer_id, amount, paid_at FROM stripe_payments
UNION ALL
SELECT id, customer_id, amount, paid_at FROM wire_payments`,
    repairedRewriteSql: `SELECT id, customer_id, amount, paid_at FROM stripe_payments
UNION ALL
SELECT id, customer_id, amount, paid_at FROM wire_payments`,
    teachingPoint:
      'UNION is a DISTINCT operation over the combined bag. Use UNION ALL unless deduplication is the intent.',
  },
  {
    id: 'chinook-optimize-slow',
    title: 'Optimize & Prove: correlated subqueries to grouped CTEs',
    description:
      'Two correlated per-customer subqueries are rewritten as grouped CTEs joined once. The verifier must prove the faster rewrite equivalent, including empty groups.',
    mode: 'optimize',
    schemaDDL: CHINOOK_SCHEMA,
    originalSql: `SELECT c.CustomerId, c.FirstName, c.LastName,
       (SELECT SUM(i.Total)
          FROM Invoice i
         WHERE i.CustomerId = c.CustomerId) AS total_spent,
       (SELECT COUNT(DISTINCT il.TrackId)
          FROM InvoiceLine il
          JOIN Invoice i2 ON i2.InvoiceId = il.InvoiceId
         WHERE i2.CustomerId = c.CustomerId) AS track_count
FROM Customer c`,
    rewriteSql: `WITH spend AS (
  SELECT CustomerId, SUM(Total) AS total_spent
  FROM Invoice
  GROUP BY CustomerId
), tracks AS (
  SELECT i.CustomerId, COUNT(DISTINCT il.TrackId) AS track_count
  FROM Invoice i
  JOIN InvoiceLine il ON il.InvoiceId = i.InvoiceId
  GROUP BY i.CustomerId
)
SELECT c.CustomerId, c.FirstName, c.LastName,
       s.total_spent,
       COALESCE(t.track_count, 0) AS track_count
FROM Customer c
LEFT JOIN spend s ON s.CustomerId = c.CustomerId
LEFT JOIN tracks t ON t.CustomerId = c.CustomerId`,
    sqlitePath: CHINOOK_SQLITE,
    expectedCategory: 'EQUIVALENT',
    expectedDivergent: false,
    repairedOriginalSql: `SELECT c.CustomerId, c.FirstName, c.LastName,
       (SELECT SUM(i.Total)
          FROM Invoice i
         WHERE i.CustomerId = c.CustomerId) AS total_spent,
       (SELECT COUNT(DISTINCT il.TrackId)
          FROM InvoiceLine il
          JOIN Invoice i2 ON i2.InvoiceId = il.InvoiceId
         WHERE i2.CustomerId = c.CustomerId) AS track_count
FROM Customer c`,
    repairedRewriteSql: `WITH spend AS (
  SELECT CustomerId, SUM(Total) AS total_spent
  FROM Invoice
  GROUP BY CustomerId
), tracks AS (
  SELECT i.CustomerId, COUNT(DISTINCT il.TrackId) AS track_count
  FROM Invoice i
  JOIN InvoiceLine il ON il.InvoiceId = i.InvoiceId
  GROUP BY i.CustomerId
)
SELECT c.CustomerId, c.FirstName, c.LastName,
       s.total_spent,
       COALESCE(t.track_count, 0) AS track_count
FROM Customer c
LEFT JOIN spend s ON s.CustomerId = c.CustomerId
LEFT JOIN tracks t ON t.CustomerId = c.CustomerId`,
    teachingPoint:
      'Correlated subqueries can be replaced by one grouped scan per relation, but empty groups need COALESCE to preserve COUNT(...) = 0.',
  },
];

/** Look up a preset by id. Throws when the id is unknown. */
export function getPreset(id: string): PresetCase {
  const preset = PRESETS.find((candidate) => candidate.id === id);
  if (!preset) {
    throw new Error(
      `Unknown preset "${id}". Available presets: ${PRESETS.map((candidate) => candidate.id).join(', ')}`,
    );
  }
  return preset;
}
