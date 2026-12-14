const TrackerDB = require('../database.js');
const path = require('path');

async function main() {
  const opencodePath = process.argv[2] || path.join(process.env.APPDATA || '', 'opencode', 'opencode.db');
  console.log('Importing from:', opencodePath);
  
  const db = new TrackerDB('data/tracker.sqlite');
  await db.init();
  
  const imported = await db.importOpencode(opencodePath);
  console.log(`Imported ${imported} new calls`);
  
  await db.close();
}

main().catch(e => { console.error(e); process.exit(1); });