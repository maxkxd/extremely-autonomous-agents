// Whether a page kept for a waiting browser click is still open: browser.ts answers,
// approvals.ts asks. A module of its own so neither has to load the other.
let alive: ((page: string) => boolean) | null = null;
export const setKeptPageCheck = (check: (page: string) => boolean) => void (alive = check);
export const keptPageAlive = (page: string) => (alive ? alive(page) : null);

// A request closed as done without its Done button (the Agency Engineer closed it after
// the person said so on the card): browser.ts gives the page kept for the person back to
// its agent, as Done does, and says where it is - '' when nothing was kept for it.
let handBack: ((request: number) => Promise<string>) | null = null;
export const setKeptHandBack = (fn: (request: number) => Promise<string>) => void (handBack = fn);
export const handBackKept = (request: number) => (handBack ? handBack(request) : Promise.resolve(''));
