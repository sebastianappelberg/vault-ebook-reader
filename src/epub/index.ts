import type { BookFile, CreateView, OpenBookFile } from "../contract";
import { openArchive } from "./archive";
import { extractCover } from "./cover";
import { Library } from "./library";
import { EpubView } from "./view";

export const createEpubView: CreateView = container => new EpubView(container);

export const openEpubFile: OpenBookFile = async (data): Promise<BookFile> => {
  const archive = await openArchive(data);
  const library = new Library(archive);
  let closed = false;
  return {
    info: async () => library.metadata,
    cover: async width => (closed ? null : extractCover(archive, width)),
    place: async highlights => (await library.place(highlights)).map(({ placement }) => placement),
    pointAt: async pos => (closed ? null : library.pointAt(pos)),
    destroy: () => {
      closed = true;
      library.close();
    },
  };
};
