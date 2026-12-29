// Runs in the harness page, as `window.services`: what the library is given, with two books.
import { FakeLibrary, fakeServices, libraryBook } from "../fakes";

const services = fakeServices({ library: new FakeLibrary([libraryBook({ path: "Books/One.epub" }), libraryBook({ path: "Books/Two.pdf" })]) });
declare global { interface Window { services: typeof services } }
window.services = services;
