// Gebruik: npm run import -- pad/naar/NetwerkVTIZ.xlsx
const fs = require('fs');
const { importWorkbook } = require('../server/importer');
const file = process.argv[2];
if (!file) { console.error('Gebruik: npm run import -- <bestand.xlsx>'); process.exit(1); }
importWorkbook(fs.readFileSync(file)).then((r) => {
  console.log(`Geïmporteerd: ${r.imported} toestellen, automatisch geplaatst: ${r.autoPlaced}`);
}).catch((e) => { console.error(e); process.exit(1); });
