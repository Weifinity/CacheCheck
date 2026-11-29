// Common English words that mainstream tokenizers (OpenAI o200k/cl100k and
// Claude's) encode as a single token when preceded by a space. Building test
// prefixes from them makes the token count of a prefix predictable: roughly one
// token per word. The detector still measures the real tokens-per-word slope
// from two prefixes of different lengths, so a tokenizer that merges a few pairs
// does not break the injection check.
export const WORDS: readonly string[] = dedupe([
  "time", "year", "people", "way", "day", "man", "thing", "woman", "life", "child",
  "world", "school", "state", "family", "student", "group", "country", "problem", "hand", "part",
  "place", "case", "week", "company", "system", "program", "question", "work", "number", "night",
  "point", "home", "water", "room", "mother", "area", "money", "story", "fact", "month",
  "lot", "right", "study", "book", "eye", "job", "word", "business", "issue", "side",
  "kind", "head", "house", "service", "friend", "father", "power", "hour", "game", "line",
  "end", "member", "law", "car", "city", "name", "team", "minute", "idea", "body",
  "information", "back", "parent", "face", "level", "office", "door", "health", "person", "art",
  "war", "history", "party", "result", "change", "morning", "reason", "research", "girl", "moment",
  "air", "teacher", "force", "education", "foot", "boy", "age", "policy", "process", "music",
  "market", "sense", "nation", "plan", "college", "interest", "death", "experience", "effect", "class",
  "control", "care", "field", "development", "role", "effort", "rate", "heart", "show", "leader",
  "light", "voice", "wife", "police", "mind", "price", "report", "decision", "son", "view",
  "town", "road", "arm", "difference", "value", "building", "action", "model", "season", "society",
  "tax", "director", "position", "player", "record", "paper", "space", "ground", "form", "event",
  "matter", "center", "couple", "site", "project", "activity", "star", "table", "need", "court",
  "oil", "situation", "cost", "industry", "figure", "street", "image", "phone", "data", "picture",
  "practice", "piece", "land", "product", "doctor", "wall", "patient", "worker", "news", "test",
  "movie", "north", "love", "support", "technology", "step", "baby", "computer", "type", "attention",
  "film", "tree", "source", "hair", "window", "evidence", "truth", "song", "letter", "network",
  "summer", "camp", "river", "garden", "train", "plant", "glass", "stone", "paint", "chair",
  "bread", "horse", "ocean", "island", "bridge", "engine", "metal", "silver", "gold", "cloud",
  "rain", "snow", "wind", "fire", "earth", "forest", "animal", "bird", "fish", "flower",
  "apple", "orange", "coffee", "milk", "sugar", "salt", "dinner", "lunch", "kitchen", "window",
  "ticket", "station", "airport", "hotel", "beach", "mountain", "valley", "desert", "village", "farm",
  "factory", "bank", "store", "shop", "library", "museum", "theater", "church", "hospital", "prison",
  "army", "navy", "battle", "peace", "freedom", "justice", "danger", "safety", "energy", "weather",
  "language", "culture", "science", "nature", "reading", "writing", "drawing", "dance", "sport", "ball",
  "box", "bag", "key", "lock", "clock", "watch", "map", "plane", "boat", "ship",
  "truck", "bike", "wheel", "seat", "bed", "floor", "roof", "corner", "edge", "surface",
]);

function dedupe(list: string[]): readonly string[] {
  return Object.freeze(Array.from(new Set(list)));
}

const MAX_UINT32 = 0x1_0000_0000;

function cryptoSource(): Crypto {
  const source = (globalThis as { crypto?: Crypto }).crypto;
  if (!source || typeof source.getRandomValues !== "function") {
    throw new Error("当前环境没有安全随机数生成器（crypto.getRandomValues）");
  }
  return source;
}

// randomWords returns `count` words chosen uniformly at random. Each run gets a
// fresh sequence, so nobody (including other users of the same relay) can have
// cached it before.
export function randomWords(count: number): string[] {
  const source = cryptoSource();
  const out: string[] = new Array(count);
  const chunk = new Uint32Array(Math.min(count, 16384));
  let filled = 0;
  while (filled < count) {
    const take = Math.min(chunk.length, count - filled);
    const view = take === chunk.length ? chunk : chunk.subarray(0, take);
    source.getRandomValues(view);
    for (let i = 0; i < take; i++) {
      const index = Math.floor(((view[i] ?? 0) / MAX_UINT32) * WORDS.length);
      out[filled + i] = WORDS[index] ?? "time";
    }
    filled += take;
  }
  return out;
}

export function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  cryptoSource().getRandomValues(buf);
  return Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
}
