import { DatabaseSync } from 'node:sqlite';
import { readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
// Beside this file, where mistri.json looks for it, or at the path given.
const dbPath = process.argv[2] ?? join(here, 'atelier.db');
const photosDir = join(here, 'photos');
rmSync(dbPath, { force: true });

const db = new DatabaseSync(dbPath);
db.exec(`
  PRAGMA foreign_keys = ON;

  CREATE TABLE product (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sku TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    category TEXT NOT NULL CHECK(category IN ('outerwear', 'tailoring', 'knitwear', 'footwear', 'objects')),
    availability TEXT NOT NULL CHECK(availability IN ('in_stock', 'best_seller', 'sale', 'limited')),
    price INTEGER NOT NULL,
    compare_at INTEGER,
    color TEXT NOT NULL,
    material TEXT NOT NULL,
    fit TEXT NOT NULL,
    origin TEXT NOT NULL,
    dimensions TEXT NOT NULL,
    care TEXT NOT NULL,
    description TEXT NOT NULL,
    featured INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE product_photo (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    product_id INTEGER NOT NULL REFERENCES product(id) ON DELETE CASCADE,
    position INTEGER NOT NULL DEFAULT 1,
    caption TEXT NOT NULL,
    file_name TEXT NOT NULL,
    content_type TEXT NOT NULL,
    byte_size INTEGER NOT NULL,
    data BLOB NOT NULL,
    thumbnail BLOB NOT NULL
  );

  CREATE TABLE reservation (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    reference TEXT NOT NULL UNIQUE,
    sku TEXT NOT NULL,
    name TEXT NOT NULL,
    email TEXT NOT NULL,
    size TEXT,
    notes TEXT,
    created_at TEXT NOT NULL
  );
`);

const products = [
  {
    sku: 'AT-102',
    title: 'Tailored Linen Overcoat',
    category: 'tailoring',
    availability: 'sale',
    price: 24900,
    compare_at: 32000,
    color: 'Oatmeal',
    material: '100% Belgian Flax Linen',
    fit: 'Relaxed architectural shoulder, below-knee',
    origin: 'Woven in Flanders, tailored in Porto',
    dimensions: 'Back length 114 cm · Chest 118 cm (Size M)',
    care: 'Dry clean or gentle cold steam; press inside out',
    description:
      'Cut from substantial 380 gsm unbleached Belgian flax linen with dropped shoulders, hand-finished notched lapels, genuine horn buttons, and a single center back vent for effortless drape.',
    featured: 1,
    photos: [
      { slug: 'linen-overcoat', caption: 'Front view — Oatmeal Belgian Flax Linen' },
      { slug: 'linen-overcoat-lapel', caption: 'Pick-stitched lapel & natural horn button detail' },
      { slug: 'linen-overcoat-back', caption: 'Back silhouette with tailored center vent' },
    ],
  },
  {
    sku: 'AT-101',
    title: 'Sculptural Wool Trench Coat',
    category: 'outerwear',
    availability: 'best_seller',
    price: 42000,
    compare_at: null,
    color: 'Sandstone',
    material: '100% Double-Faced Merino Wool',
    fit: 'Cinched waist with detachable tie belt',
    origin: 'Milled in Biella, Italy',
    dimensions: 'Back length 118 cm · Raglan sleeve',
    care: 'Specialist wool dry clean only',
    description:
      'Double-faced Italian virgin wool trench engineered with clean hand-linked seams, wide sculptural lapels, and a tonal sash belt that wears structured or open.',
    featured: 1,
    photos: [{ slug: 'wool-trench', caption: 'Front view — Sandstone Double-Faced Merino' }],
  },
  {
    sku: 'AT-106',
    title: 'Handcrafted Ceramic Vessel No. 4',
    category: 'objects',
    availability: 'limited',
    price: 16000,
    compare_at: null,
    color: 'Raw Clay',
    material: 'Reduction-Fired Matte Stoneware',
    fit: 'Numbered studio edition of 50',
    origin: 'Wheel-thrown in Kyoto, Japan',
    dimensions: 'Height 24 cm · Diameter 17 cm · Weight 1.4 kg',
    care: 'Wipe gently with damp cloth; waterproof glazed interior',
    description:
      'Individually wheel-thrown stoneware vessel dipped in a mineral charcoal ash glaze over an exposed raw terracotta foot. Each silhouette carries subtle variations from the reduction kiln.',
    featured: 1,
    photos: [{ slug: 'ceramic-vessel', caption: 'Studio profile — Matte Charcoal & Raw Clay' }],
  },
  {
    sku: 'AT-103',
    title: 'Ribbed Cashmere Mock-Neck',
    category: 'knitwear',
    availability: 'sale',
    price: 27500,
    compare_at: 34000,
    color: 'Camel Oat',
    material: '100% Grade-A Mongolian Cashmere',
    fit: 'Boxy relaxed body with saddle shoulder',
    origin: 'Knitted in Hawick, Scotland',
    dimensions: '7-gauge 4-ply fisherman rib · Length 64 cm',
    care: 'Hand wash cold with wool wash; dry flat',
    description:
      'Substantial 4-ply fisherman rib sweater knitted from traceable Mongolian cashmere. Framed by a structured mock collar that holds its architecture season after season.',
    featured: 1,
    photos: [{ slug: 'cashmere-knit', caption: 'Front view — 4-Ply Camel Oat Cashmere' }],
  },
  {
    sku: 'AT-104',
    title: 'Architectural Leather Loafer',
    category: 'footwear',
    availability: 'best_seller',
    price: 38000,
    compare_at: null,
    color: 'Obsidian',
    material: 'Vegetable-Tanned Italian Calfskin',
    fit: 'True to size · Blake-stitched leather sole',
    origin: 'Hand-lasted in Marche, Italy',
    dimensions: '24 mm stacked leather heel · Unlined vamp',
    care: 'Condition with neutral cream; store with cedar shoe trees',
    description:
      'Minimalist slip-on loafer defined by a clean raised apron seam, subtle square-round toe, and supple calfskin lining that molds to the foot with wear.',
    featured: 1,
    photos: [{ slug: 'leather-loafer', caption: 'Three-quarter profile — Matte Obsidian Calfskin' }],
  },
  {
    sku: 'AT-108',
    title: 'Relaxed Pleated Wool Trouser',
    category: 'tailoring',
    availability: 'in_stock',
    price: 21000,
    compare_at: 26000,
    color: 'Warm Stone',
    material: '100% High-Twist Tropical Wool',
    fit: 'Mid-to-high rise, wide straight leg',
    origin: 'Tailored in Porto, Portugal',
    dimensions: 'Inseam 80 cm · Hem opening 24.5 cm',
    care: 'Dry clean or steam to refresh crisp crease',
    description:
      'Breathable high-twist tropical wool trousers tailored with deep double front pleats, an extended horn-button waistband tab, and fluid full-length drape.',
    featured: 0,
    photos: [{ slug: 'pleated-trouser', caption: 'Front view — Warm Stone Tropical Wool' }],
  },
];

const insertProduct = db.prepare(`
  INSERT INTO product (sku, title, category, availability, price, compare_at, color, material, fit, origin, dimensions, care, description, featured)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

const insertPhoto = db.prepare(`
  INSERT INTO product_photo (product_id, position, caption, file_name, content_type, byte_size, data, thumbnail)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
`);

for (const item of products) {
  const result = insertProduct.run(
    item.sku,
    item.title,
    item.category,
    item.availability,
    item.price,
    item.compare_at,
    item.color,
    item.material,
    item.fit,
    item.origin,
    item.dimensions,
    item.care,
    item.description,
    item.featured,
  );
  const productId = Number(result.lastInsertRowid);
  item.photos.forEach((photo, idx) => {
    const data = readFileSync(join(photosDir, `${photo.slug}.webp`));
    const thumb = readFileSync(join(photosDir, `${photo.slug}-thumb.webp`));
    insertPhoto.run(productId, idx + 1, photo.caption, `${photo.slug}.webp`, 'image/webp', data.byteLength, data, thumb);
  });
}

db.close();
console.log(`Seeded ${products.length} products and studio photos into ${dbPath}`);
