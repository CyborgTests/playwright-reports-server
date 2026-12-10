import { statfs } from 'node:fs/promises';
import { withError } from '../withError.js';
import { DATA_FOLDER } from './constants.js';

export interface VolumeSpace {
  freeBytes: number;
  totalBytes: number;
}

/** Free and total bytes of the volume holding the data folder; null when it can't be measured. */
export async function measureVolume(folder: string = DATA_FOLDER): Promise<VolumeSpace | null> {
  const { result } = await withError(statfs(folder, { bigint: true }));
  if (!result) return null;
  return {
    freeBytes: Number(result.bavail * result.bsize),
    totalBytes: Number(result.blocks * result.bsize),
  };
}

export const freePercent = (space: VolumeSpace): number =>
  space.totalBytes > 0 ? (space.freeBytes / space.totalBytes) * 100 : 0;

export const minFreeBytes = (space: VolumeSpace, minFreePercent: number): number =>
  Math.ceil((space.totalBytes * minFreePercent) / 100);
