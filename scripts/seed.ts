import { loadCatalogue, seedCatalogue, verifyCatalogue } from './catalogue.ts';
import { postgresUrl } from '../server/config.ts';
import { createDb } from '../server/db.ts';

async function main() {
  const url = postgresUrl.safeParse(process.env.DATABASE_URL);
  if (!url.success) {
    console.error('Set DATABASE_URL to the intended PostgreSQL database in your environment or ignored .env.local.');
    process.exitCode = 1;
    return;
  }

  let catalogue;
  try {
    catalogue = await loadCatalogue();
  } catch (error) {
    // JSON parser errors can contain input text, so only print errors from our own source validation.
    const message = error instanceof Error && error.constructor === Error && !('code' in error)
      ? error.message : 'Could not read the original catalogue JSON.';
    console.error(message);
    process.exitCode = 1;
    return;
  }

  const db = createDb(url.data);
  try {
    const verifyOnly = process.argv.includes('--verify');
    const counts = verifyOnly ? await verifyCatalogue(db, catalogue) : await seedCatalogue(db, catalogue);
    console.info(JSON.stringify({ event: 'catalogue_verified', ...counts }));
  } catch (error) {
    const message = error instanceof Error && error.message === 'Database catalogue differs from the supplied source.'
      ? error.message : 'Catalogue operation failed. Check PostgreSQL connectivity and migration status.';
    console.error(message);
    process.exitCode = 1;
  } finally {
    await db.$disconnect();
  }
}

await main();
