// Where the owner is in a book. One keeper per book, shared by all tabs that show it: they only tell it where the owner
// moved to. What is written is always the last of these places, whichever tab it came from.

import type { BookRef, PlaceStore, SavedPlace } from "../contract";
import { now } from "../shared";
import { Failures } from "./failures";

export type Spot = Pick<SavedPlace, "at" | "pos">;
type SavedPlaces = Awaited<ReturnType<PlaceStore["load"]>>;

/** `isOwn`: from this device. It could be read only after the owner had moved, or couldn't be opened. */
export interface Offer { place: SavedPlace; isOwn: boolean }

/** How long the owner stays somewhere before that is written. */
const SAVE_DELAY = 5000;
/** Within one percent, two places count as the same. */
const isFar = (a: Spot, pos: number) => Math.abs(a.pos - pos) > 0.01;
/** After this much, or this many movements, the owner has read on, and an offer is of no use any more. */
const READ_ON = 0.03;
const MOVEMENTS = 3;

const NOT_LOADED = "Your saved reading place couldn't be loaded";
const NOT_SAVED = "Your reading place couldn't be saved";

const keepers = new WeakMap<PlaceStore, Map<string, PlaceKeeper>>();

/** The one keeper of this book. */
export function keeperOf(store: PlaceStore, sha256: string): PlaceKeeper {
  let books = keepers.get(store);
  if (!books) keepers.set(store, books = new Map());
  let keeper = books.get(sha256);
  if (!keeper) books.set(sha256, keeper = new PlaceKeeper(store, sha256, () => books.delete(sha256)));
  return keeper;
}

export class PlaceKeeper {
  private readonly store: PlaceStore;
  private readonly sha256: string;
  private readonly forget: () => void;
  /** The tabs, each by what it does when the offer changes. */
  private readonly tabs = new Set<() => void>();
  /** Where the owner moved to last, in any tab. */
  private latest: (Spot & { book: BookRef; time: string }) | null = null;
  /** `latest` isn't written yet. */
  private unsaved = false;
  /** What this device's note holds, as last read or written. Null if there is nothing, or it isn't known. */
  private saved: Spot | null = null;
  /** Whether this device's place has been read. Before that nothing is written, as it could overwrite one. */
  private known = false;
  /** What was read, until it is known where the owner is and so what to offer. */
  private found: SavedPlaces & { isFirst: boolean } | null = null;
  /** When the newest place of another device was saved, among those that were compared already. */
  private seen: string | null = null;
  /** The first is offered now, and the others after it. */
  private offers: Offer[] = [];
  /** Where the owner is, also if they only opened the book there. */
  private pos = 0;
  /** What the view said when the book was open. Reading on is measured from there. Null until then. */
  private shown: number | null = null;
  /** Movements are numbered as they happen, as each tab tells of its own only once it has settled. */
  private movements = 0;
  /** The number of the movement that led to `latest`. */
  private latestMovement = 0;
  private tell: (message: string) => void = () => {};
  private readonly failures = new Failures(message => this.tell(message));
  /** Since the first offer: where the owner went first, and how many movements followed. */
  private since: { pos: number; movements: number } | null = null;
  private loading: Promise<boolean> | null = null;
  /** How many tabs are waiting for the places to open the book at one. */
  private opening = 0;
  private writing: Promise<void> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** Stops listening to what a sync brings. */
  private unwatch: (() => void) | null = null;

  constructor(store: PlaceStore, sha256: string, forget: () => void) {
    this.store = store;
    this.sha256 = sha256;
    this.forget = forget;
  }

  /** What to offer now. This device's own place comes first, and isn't overwritten as long as it is offered. */
  get offer(): Offer | null { return this.offers[0] ?? null; }

  /** A tab shows the book. The returned function writes what is left to write, once the tab is closed. */
  join(onOffer: () => void, tell: (message: string) => void): () => void {
    this.tabs.add(onOffer);
    this.tell = tell; // whichever tab does: it is the same owner, and it may be closed by then
    this.unwatch ??= this.store.onChange(() => void this.look());
    return () => {
      this.tabs.delete(onOffer);
      if (!this.tabs.size) {
        this.unwatch?.();
        this.unwatch = null;
      }
      // The next opening begins anew, unless a place is still waiting to be written.
      void this.flush().then(() => { if (!this.tabs.size && (!this.unsaved || this.offer?.isOwn)) this.forget(); });
    };
  }

  /** Where to open the book: the last place of any tab, or the saved one. Null if there is none, or it can't be read. */
  async open(): Promise<Spot | null> {
    this.opening++;
    await this.load();
    this.opening--;
    return this.latest ?? this.saved;
  }

  /**
   * The book is open here, without the owner having moved. `opened` is the place it was opened at: the view shows some
   * text above it as well, so in a short book `pos` can be more than one percent before it.
   */
  arrived(pos: number, opened = pos) {
    this.pos = opened;
    this.shown = pos;
    if (!this.found) return;
    this.compare();
    this.since = { pos, movements: 0 };
  }

  /** The owner is moving. Gives the number of this movement, for `moved`. */
  moving(): number { return ++this.movements; }

  /** That movement led to here. Never to be told for what only the layout did. */
  moved(book: BookRef, { at, pos }: Spot, movement: number) {
    if (movement < this.latestMovement) return; // the owner has moved in another tab since
    this.latestMovement = movement;
    this.pos = pos;
    this.latest = { book, at, pos, time: now() };
    this.unsaved = true;
    if (this.found) this.compare();
    else if (this.offer) {
      if (!this.since) this.since = { pos, movements: 0 };
      else if (Math.abs(pos - this.since.pos) > READ_ON || ++this.since.movements >= MOVEMENTS) this.setOffers(this.offers.slice(1));
    }
    this.saveSoon();
  }

  /** The owner takes the offer, or else dismisses it. The next one follows. */
  answer(taken: boolean) {
    const [offer, ...rest] = this.offers;
    if (!offer) return;
    if (taken) this.pos = offer.place.pos;
    if (taken && offer.isOwn) { // the place in the note holds, not the one the owner leaves
      if (this.latest) this.latest = { ...this.latest, at: offer.place.at, pos: offer.place.pos, time: offer.place.time };
      this.unsaved = false;
    }
    this.setOffers(rest);
    if (this.unsaved) this.saveSoon();
  }

  /** Writes the latest place now. What fails is tried again at the next occasion, with the latest place then. */
  flush(): Promise<void> {
    clearTimeout(this.timer);
    return this.writing = this.writing.then(() => this.write());
  }

  private saveSoon() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), SAVE_DELAY);
  }

  private async write() {
    if (!this.unsaved || !this.known && !await this.load()) return;
    const { latest, saved } = this;
    if (!latest || !this.unsaved || this.offer?.isOwn) return;
    this.unsaved = false;
    if (saved && saved.at === latest.at && saved.pos === latest.pos) return;
    try {
      await this.store.save(latest.book, { at: latest.at, pos: latest.pos }, latest.time);
      this.saved = latest;
      this.failures.works(NOT_SAVED);
    } catch (error) {
      this.failures.failed(NOT_SAVED, error);
      this.saved = null; // it may have been written nevertheless
      this.unsaved = true;
    }
  }

  /** One reading at a time, so the last one done is also the last one begun. */
  private load(): Promise<boolean> {
    return this.loading ??= this.store.load(this.sha256).then(({ own, other }) => {
      this.failures.works(NOT_LOADED);
      if (this.known && !this.opening) { // only a sync asked for it
        const last = this.found?.other?.time ?? this.seen;
        const isNewer = !!other && (last === null || Date.parse(other.time) > Date.parse(last));
        if (this.movements || !isNewer) return true;
      }
      this.found = { own, other, isFirst: !this.known || !!this.found?.isFirst };
      if (!this.known) this.saved = own;
      this.known = true;
      if (this.unsaved && this.latest) this.compare();
      return true;
    }, error => {
      this.failures.failed(NOT_LOADED, error);
      return false;
    }).finally(() => { this.loading = null; });
  }

  /**
   * A sync often brings another device's place just after the book was opened. It is offered as if it had been there then,
   * but not once the owner has moved: they are reading here now, and the next opening offers it. If the places couldn't be
   * read at opening, this makes up for it.
   */
  private async look() {
    if (this.movements) return;
    await this.loading; // it may have begun before the change
    if (this.movements || !this.tabs.size) return;
    await this.load();
    // `arrived` follows if the book is still on its way to where it opens, and `moved` if the owner is moving.
    if (this.found && this.shown !== null && !this.movements) this.arrived(this.shown, this.pos);
  }

  /** Offers the places found, and still those that the owner hasn't answered. */
  private compare() {
    const { own, other, isFirst } = this.found!;
    this.found = null;
    if (other) this.seen = other.time;
    const waiting = this.offers.find(({ isOwn }) => !isOwn);
    // Read again for another tab, this device's is only what we wrote. One that is offered already still is.
    const offers = isFirst && own ? [{ place: own, isOwn: true }] : this.offers.filter(({ isOwn }) => isOwn);
    const time = waiting?.place.time ?? (isFirst ? own?.time : this.latest?.time ?? own?.time);
    if (other && (!time || Date.parse(other.time) > Date.parse(time))) offers.push({ place: other, isOwn: false });
    else if (waiting) offers.push(waiting);
    this.setOffers(offers);
  }

  /** Leaves out what is where the owner is, but only once its turn has come: they may go elsewhere before. */
  private setOffers(offers: Offer[]) {
    const next = offers.findIndex(({ place }) => isFar(place, this.pos));
    this.offers = next < 0 ? [] : offers.slice(next);
    this.since = null;
    for (const onOffer of [...this.tabs]) onOffer();
  }
}
