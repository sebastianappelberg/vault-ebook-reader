import type { CreateView } from "../contract";
import { EpubView } from "./view";

export const createEpubView: CreateView = container => new EpubView(container);
