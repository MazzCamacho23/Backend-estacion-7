// Configuración de Prisma (reemplaza la sección "prisma" de package.json, obsoleta en Prisma 7).
// Con este archivo Prisma ya no carga el .env por su cuenta: se carga aquí.
import 'dotenv/config';
import path from 'node:path';
import { defineConfig } from 'prisma/config';

export default defineConfig({
  schema: path.join('prisma', 'schema.prisma'),
  migrations: {
    path: path.join('prisma', 'migrations'),
    seed: 'tsx prisma/seed.ts',
  },
});
