import { readdir } from "node:fs/promises";
import { SQL } from "bun";

export async function migrate(sql: SQL, dir = `${import.meta.dir}/migrations`) {
  await sql.unsafe("create table if not exists schema_migrations (name text primary key); alter table schema_migrations enable row level security;");
  const done = new Set((await sql`select name from schema_migrations`).map((r: { name: string }) => r.name));
  const applied: string[] = [];
  for (const file of (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort()) {
    if (done.has(file)) continue;
    const text = await Bun.file(`${dir}/${file}`).text();
    await sql.begin(async (tx) => {
      await tx.unsafe(text);
      await tx`insert into schema_migrations (name) values (${file})`;
    });
    applied.push(file);
  }
  return applied;
}

if (import.meta.main) {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("DATABASE_URL is required");
    process.exit(1);
  }
  const sql = new SQL(url, { max: 1 });
  const applied = await migrate(sql);
  console.log(applied.length ? `applied: ${applied.join(", ")}` : "up to date");
  await sql.close();
}
