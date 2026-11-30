const fs = require('fs');
const path = require('path');

const API_BASE = 'https://bible-app.leyesapps.workers.dev';
// Skip niv since it's already downloaded
const TRANSLATIONS = ['amp', 'nlt'];
const OUTPUT_DIR = path.join(__dirname, 'public', 'translations');

// Book data from bibleLoader.ts
const BOOKS = [
  {id:"GEN",name:"Genesis",chapters:50},{id:"EXO",name:"Exodus",chapters:40},
  {id:"LEV",name:"Leviticus",chapters:27},{id:"NUM",name:"Numbers",chapters:36},
  {id:"DEU",name:"Deuteronomy",chapters:34},{id:"JOS",name:"Joshua",chapters:24},
  {id:"JDG",name:"Judges",chapters:21},{id:"RUT",name:"Ruth",chapters:4},
  {id:"1SA",name:"1 Samuel",chapters:31},{id:"2SA",name:"2 Samuel",chapters:24},
  {id:"1KI",name:"1 Kings",chapters:22},{id:"2KI",name:"2 Kings",chapters:25},
  {id:"1CH",name:"1 Chronicles",chapters:29},{id:"2CH",name:"2 Chronicles",chapters:36},
  {id:"EZR",name:"Ezra",chapters:10},{id:"NEH",name:"Nehemiah",chapters:13},
  {id:"EST",name:"Esther",chapters:10},{id:"JOB",name:"Job",chapters:42},
  {id:"PSA",name:"Psalms",chapters:150},{id:"PRO",name:"Proverbs",chapters:31},
  {id:"ECC",name:"Ecclesiastes",chapters:12},{id:"SNG",name:"Song of Solomon",chapters:8},
  {id:"ISA",name:"Isaiah",chapters:66},{id:"JER",name:"Jeremiah",chapters:52},
  {id:"LAM",name:"Lamentations",chapters:5},{id:"EZK",name:"Ezekiel",chapters:48},
  {id:"DAN",name:"Daniel",chapters:12},{id:"HOS",name:"Hosea",chapters:14},
  {id:"JOL",name:"Joel",chapters:3},{id:"AMO",name:"Amos",chapters:9},
  {id:"OBA",name:"Obadiah",chapters:1},{id:"JON",name:"Jonah",chapters:4},
  {id:"MIC",name:"Micah",chapters:7},{id:"NAH",name:"Nahum",chapters:3},
  {id:"HAB",name:"Habakkuk",chapters:3},{id:"ZEP",name:"Zephaniah",chapters:3},
  {id:"HAG",name:"Haggai",chapters:2},{id:"ZEC",name:"Zechariah",chapters:14},
  {id:"MAL",name:"Malachi",chapters:4},{id:"MAT",name:"Matthew",chapters:28},
  {id:"MRK",name:"Mark",chapters:16},{id:"LUK",name:"Luke",chapters:24},
  {id:"JHN",name:"John",chapters:21},{id:"ACT",name:"Acts",chapters:28},
  {id:"ROM",name:"Romans",chapters:16},{id:"1CO",name:"1 Corinthians",chapters:16},
  {id:"2CO",name:"2 Corinthians",chapters:13},{id:"GAL",name:"Galatians",chapters:6},
  {id:"EPH",name:"Ephesians",chapters:6},{id:"PHP",name:"Philippians",chapters:4},
  {id:"COL",name:"Colossians",chapters:4},{id:"1TH",name:"1 Thessalonians",chapters:5},
  {id:"2TH",name:"2 Thessalonians",chapters:3},{id:"1TI",name:"1 Timothy",chapters:6},
  {id:"2TI",name:"2 Timothy",chapters:4},{id:"TIT",name:"Titus",chapters:3},
  {id:"PHM",name:"Philemon",chapters:1},{id:"HEB",name:"Hebrews",chapters:13},
  {id:"JAS",name:"James",chapters:5},{id:"1PE",name:"1 Peter",chapters:5},
  {id:"2PE",name:"2 Peter",chapters:3},{id:"1JN",name:"1 John",chapters:5},
  {id:"2JN",name:"2 John",chapters:1},{id:"3JN",name:"3 John",chapters:1},
  {id:"JUD",name:"Jude",chapters:1},{id:"REV",name:"Revelation",chapters:22}
];

async function downloadTranslation(translationId) {
  console.log(`\nDownloading ${translationId.toUpperCase()}...`);
  
  // Load existing data if file exists (for resuming)
  const outputPath = path.join(OUTPUT_DIR, `${translationId}.json`);
  let fullData = {};
  if (fs.existsSync(outputPath)) {
    fullData = JSON.parse(fs.readFileSync(outputPath, 'utf8'));
    const existingBooks = Object.keys(fullData).length;
    console.log(`Resuming from ${existingBooks} books already downloaded`);
  }
  
  let totalChapters = 0;
  let successCount = 0;
  let failCount = 0;

  for (const book of BOOKS) {
    // Skip books already downloaded
    if (fullData[book.id] && Object.keys(fullData[book.id]).length === book.chapters) {
      console.log(`  Skipping ${book.id} (already complete)`);
      continue;
    }
    
    fullData[book.id] = {};
    for (let chapter = 1; chapter <= book.chapters; chapter++) {
      totalChapters++;
      const url = `${API_BASE}/api/bible/${translationId}/${book.id}/${chapter}`;
      try {
        const res = await fetch(url);
        if (res.ok) {
          const data = await res.json();
          fullData[book.id][String(chapter)] = data;
          successCount++;
        } else {
          failCount++;
          console.log(`  FAIL: ${translationId}/${book.id}/${chapter} -> ${res.status}`);
        }
      } catch (err) {
        failCount++;
        console.log(`  ERROR: ${translationId}/${book.id}/${chapter} -> ${err.message}`);
      }
      // Small delay to avoid rate limiting
      await new Promise(r => setTimeout(r, 100));
    }
    
    // Save after each book
    fs.writeFileSync(outputPath, JSON.stringify(fullData));
    const booksDone = Object.keys(fullData).filter(b => Object.keys(fullData[b]).length === BOOKS.find(x => x.id === b).chapters).length;
    console.log(`  ${book.id} complete (${booksDone}/${BOOKS.length} books)`);
  }

  const sizeMB = (fs.statSync(outputPath).size / 1024 / 1024).toFixed(2);
  console.log(`\n${translationId.toUpperCase()} complete: ${successCount} success, ${failCount} failed, ${sizeMB} MB`);
  return { success: successCount, failed: failCount, size: sizeMB };
}

async function main() {
  // Create output directory
  if (!fs.existsSync(OUTPUT_DIR)) {
    fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  }

  const results = {};
  for (const translation of TRANSLATIONS) {
    results[translation] = await downloadTranslation(translation);
  }

  console.log('\n=== SUMMARY ===');
  let totalSize = 0;
  for (const [trans, result] of Object.entries(results)) {
    console.log(`${trans.toUpperCase()}: ${result.success} chapters, ${result.size} MB`);
    totalSize += parseFloat(result.size);
  }
  console.log(`Total size: ${totalSize.toFixed(2)} MB`);
}

main().catch(console.error);
