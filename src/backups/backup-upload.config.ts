import { BadRequestException } from '@nestjs/common';
import type { Request } from 'express';
import { randomUUID } from 'node:crypto';
import { open } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { diskStorage } from 'multer';

export const MAX_BACKUP_UPLOAD_BYTES = 100 * 1024 * 1024;
export const MAX_BACKUP_UPLOAD_MB = MAX_BACKUP_UPLOAD_BYTES / (1024 * 1024);

export function isSqlBackupFilename(filename: unknown): filename is string {
  if (typeof filename !== 'string') {
    return false;
  }

  const trimmed = filename.trim();
  return (
    trimmed.length > 4 &&
    trimmed !== '.' &&
    trimmed !== '..' &&
    !/[\\/]/.test(trimmed) &&
    path.basename(trimmed) === trimmed &&
    path.extname(trimmed).toLowerCase() === '.sql'
  );
}

/** Copias que crea este programa. Excluye las importadas y las previas a una restauración. */
export function isOwnBackupFilename(filename: string): boolean {
  return /^backup-(auto|manual|shift-close)_[\w-]+\.sql$/.test(filename);
}

export function getBackupStorageDir(): string {
  return (
    process.env.BACKUP_STORAGE_DIR?.trim() ||
    path.join(process.cwd(), 'storage', 'backups')
  );
}

/** pg_dump escribe esta marca al terminar. Sin ella, la copia está truncada. */
export async function isCompleteSqlDump(filePath: string): Promise<boolean> {
  const file = await open(filePath, 'r');
  try {
    const { size } = await file.stat();
    const tail = Buffer.alloc(Math.min(size, 1024));
    await file.read(tail, 0, tail.length, size - tail.length);
    return tail.includes('-- PostgreSQL database dump complete');
  } finally {
    await file.close();
  }
}

/**
 * Un pg_dump más nuevo que el servidor puede crear copias que ese mismo servidor
 * no restaura. Las versiones constan en el encabezado del volcado.
 */
export async function findDumpVersionMismatch(
  filePath: string,
): Promise<{ server: number; tool: number } | null> {
  const file = await open(filePath, 'r');
  try {
    const { buffer, bytesRead } = await file.read(
      Buffer.alloc(1024),
      0,
      1024,
      0,
    );
    const header = buffer.toString('utf8', 0, bytesRead);
    const server = Number(
      /^-- Dumped from database version (\d+)/m.exec(header)?.[1],
    );
    const tool = Number(
      /^-- Dumped by pg_dump version (\d+)/m.exec(header)?.[1],
    );
    return tool > server ? { server, tool } : null;
  } finally {
    await file.close();
  }
}

export const backupUploadOptions = {
  storage: diskStorage({
    destination: os.tmpdir(),
    filename: (
      _request: Request,
      _file: Express.Multer.File,
      callback: (error: Error | null, filename: string) => void,
    ) => callback(null, `pizza-backup-upload-${randomUUID()}.sql`),
  }),
  limits: {
    fileSize: MAX_BACKUP_UPLOAD_BYTES,
    files: 1,
    fields: 0,
    parts: 1,
    fieldNameSize: 64,
    fieldSize: 1024,
  },
  fileFilter: (
    _request: Request,
    file: Express.Multer.File,
    callback: (error: Error | null, acceptFile: boolean) => void,
  ) => {
    if (!isSqlBackupFilename(file.originalname)) {
      callback(
        new BadRequestException('El archivo subido debe tener extensión .sql'),
        false,
      );
      return;
    }
    callback(null, true);
  },
};
