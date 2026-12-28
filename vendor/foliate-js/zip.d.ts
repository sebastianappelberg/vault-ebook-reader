export function configure(options: { useWebWorkers?: boolean; chunkSize?: number }): void;
export class BlobReader { constructor(blob: Blob); }
export class TextWriter { constructor(encoding?: string); private readonly text: true; }
export class BlobWriter { constructor(type?: string); private readonly blob: true; }
export interface Entry {
  filename: string;
  directory: boolean;
  encrypted: boolean;
  uncompressedSize: number;
  getData(writer: TextWriter): Promise<string>;
  getData(writer: BlobWriter): Promise<Blob>;
}
export class ZipReader {
  constructor(reader: BlobReader);
  getEntries(): Promise<Entry[]>;
  close(): Promise<void>;
}
