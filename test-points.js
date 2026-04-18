// Uruchom: node test-points.js
// Ten skrypt testuje endpoint punktów bezpośrednio na bazie danych

const Database = require('better-sqlite3');
const db = new Database('./data/tickets.db');

console.log('\n=== TEST SYSTEMU PUNKTÓW ===\n');

// 1. Sprawdź czy tabela point_events istnieje
try {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
  console.log('✅ Tabele w bazie:', tables.map(t => t.name).join(', '));
} catch(e) {
  console.log('❌ Błąd odczytu tabel:', e.message);
}

// 2. Sprawdź użytkowników
try {
  const users = db.prepare('SELECT id, name, email, points FROM users LIMIT 5').all();
  console.log('\n✅ Użytkownicy:', JSON.stringify(users, null, 2));
} catch(e) {
  console.log('❌ Błąd odczytu użytkowników:', e.message);
}

// 3. Test dodania punktów do pierwszego usera
try {
  const user = db.prepare('SELECT id, name, points FROM users ORDER BY id LIMIT 1').get();
  if (user) {
    const before = user.points;
    db.prepare('INSERT INTO point_events (user_id, type, points, description, created_at) VALUES (?, ?, ?, ?, ?)').run(user.id, 'manual', 5, 'Test ze skryptu', Date.now());
    db.prepare('UPDATE users SET points = MAX(0, points + ?) WHERE id = ?').run(5, user.id);
    const after = db.prepare('SELECT points FROM users WHERE id = ?').get(user.id);
    console.log(`\n✅ Test punktów: user ${user.name} (id:${user.id})`);
    console.log(`   Przed: ${before} pkt → Po: ${after.points} pkt`);
    
    // Cofnij zmianę
    db.prepare('UPDATE users SET points = ? WHERE id = ?').run(before, user.id);
    db.prepare('DELETE FROM point_events WHERE user_id = ? AND description = ? ORDER BY created_at DESC LIMIT 1').run(user.id, 'Test ze skryptu');
    console.log('   (zmiana cofnięta)');
  } else {
    console.log('⚠️  Brak użytkowników w bazie');
  }
} catch(e) {
  console.log('❌ Błąd testu punktów:', e.message);
}

// 4. Sprawdź config
try {
  const fs = require('fs');
  const cfg = JSON.parse(fs.readFileSync('./config/club.json', 'utf8'));
  console.log('\n✅ Config OK - klub:', cfg.clubName);
  console.log('   statusLevels:', cfg.statusLevels ? `${cfg.statusLevels.length} poziomów` : 'brak (używa domyślnych)');
  console.log('   standardLevel:', cfg.standardLevel ? cfg.standardLevel.label : 'brak (domyślny)');
} catch(e) {
  console.log('❌ Błąd odczytu configa:', e.message);
}

console.log('\n=== KONIEC TESTU ===');
console.log('\n⚠️  WAŻNE: Uruchom serwer ponownie:');
console.log('   1. Zatrzymaj obecny: Ctrl+C w terminalu z node server.js');
console.log('   2. Uruchom nowy:     node server.js\n');

db.close();
