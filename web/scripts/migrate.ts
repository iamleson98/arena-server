import { DEFAULT_DATABASE_PATH, openDatabase } from '../src/lib/server/db/connection.ts';
import { migrateDb } from '../src/lib/server/db/migrate.ts';

const file = process.env.DATABASE_PATH ?? DEFAULT_DATABASE_PATH;
const database = openDatabase(file);
migrateDb(database);
database.$client.close();
console.log(`migrated ${file}`);
