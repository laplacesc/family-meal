// drizzle-kit qualifies references with "public"; migrations must follow search_path so each test file can use its own schema.
import { readdir, readFile, writeFile } from 'node:fs/promises';

const folder = new URL('../drizzle/', import.meta.url);
for (const name of await readdir(folder)) {
  if (!name.endsWith('.sql')) continue;
  const file = new URL(name, folder);
  const sql = await readFile(file, 'utf8');
  const relative = sql.replaceAll('"public".', '');
  if (relative !== sql) await writeFile(file, relative);
}
