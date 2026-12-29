import type { BookFile, CreateView, OpenBookFile } from "../contract";
import { openArchive } from "./archive";
import { Library } from "./library";
import { EpubView } from "./view";

export const createEpubView: CreateView = container => new EpubView(container);

export const openEpubFile: OpenBookFile = async (data): Promise<BookFile> => {
  const library = new Library(await openArchive(data));
  return {
    info: async () => library.metadata,
    cover: async () => null, // STAND-IN (EPUB)
    place: async highlights => (await library.place(highlights)).map(({ placement }) => placement),
    pointAt: async () => null, // STAND-IN (EPUB)
    destroy: () => library.close(),
  };
};
