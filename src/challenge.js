// "Pause" protection: to loosen the rules, wait two minutes or retype ten random words.
// Random words, not a sentence: a sentence can be typed on autopilot, a word salad needs attention.
// Pure helpers; the background keeps the pending challenge. Browser global (FG.challenge) and Node module.
(function (root) {
  const WAIT_MS = 120 * 1000;
  const WORDS = 10;
  // A finished challenge stays usable this long, then a new one is needed.
  const VALID_MS = WAIT_MS + 10 * 60 * 1000;

  const LISTS = {
    en: (
      "apple river window garden silver yellow morning paper bridge candle forest ocean pencil rabbit " +
      "summer winter mountain island coffee button travel orange planet shadow thunder valley whisper " +
      "basket bottle castle desert dragon engine feather finger flower guitar hammer helmet jacket kettle " +
      "ladder lemon magnet marble meadow mirror monkey needle number pepper pillow pocket puzzle rocket " +
      "saddle sailor spider spoon stable stone sugar tiger tomato tunnel turtle velvet violin wagon " +
      "walnut wheel wizard wolf yogurt zebra anchor arrow blanket breeze cabin carpet cherry cloud " +
      "copper cotton crystal dinner falcon garlic glove harbor honey lantern lizard meteor noodle " +
      "parrot pebble pirate pumpkin quilt radar ribbon salmon scarf shovel signal tennis ticket timber"
    ).split(" "),
    ru: (
      "яблоко река окно сад серебро утро бумага мост свеча лес океан карандаш кролик лето зима гора " +
      "остров кофе пуговица поезд апельсин планета тень гром долина шёпот корзина бутылка замок пустыня " +
      "дракон двигатель перо палец цветок гитара молоток шлем куртка чайник лестница лимон магнит мрамор " +
      "луг зеркало обезьяна игла число перец подушка карман ракета паук ложка камень сахар тигр помидор " +
      "тоннель черепаха бархат скрипка телега орех колесо волшебник волк зебра якорь стрела одеяло ветер " +
      "домик ковёр вишня облако медь хлопок кристалл ужин сокол чеснок перчатка гавань мёд фонарь ящерица " +
      "лапша попугай галька пират тыква лента лосось шарф лопата сигнал теннис билет бревно маяк"
    ).split(" "),
  };

  function randomIndex(n) {
    const buf = new Uint32Array(1);
    crypto.getRandomValues(buf);
    return buf[0] % n;
  }

  function makePhrase(lang) {
    const list = LISTS[String(lang || "").toLowerCase().startsWith("ru") ? "ru" : "en"];
    return Array.from({ length: WORDS }, () => list[randomIndex(list.length)]).join(" ");
  }

  // Case, extra spaces and ё/е do not matter.
  const normalize = (text) => String(text || "").toLowerCase().replace(/ё/g, "е").trim().split(/\s+/).join(" ");
  const phraseMatches = (typed, phrase) => normalize(typed) === normalize(phrase);

  function create(lang, now) {
    const id = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, "0")).join("");
    return { id, phrase: makePhrase(lang), readyAt: now + WAIT_MS, expiresAt: now + VALID_MS };
  }

  // true when `unlock` ({ id, text }) answers the pending challenge.
  function passes(pending, unlock, now) {
    if (!pending || !unlock || unlock.id !== pending.id || now >= pending.expiresAt) return false;
    return now >= pending.readyAt || phraseMatches(unlock.text, pending.phrase);
  }

  const isValidPending = (c, now) =>
    Boolean(c) && typeof c.id === "string" && typeof c.phrase === "string" &&
    Number.isFinite(c.readyAt) && Number.isFinite(c.expiresAt) && now < c.expiresAt;

  const api = { WAIT_MS, WORDS, LISTS, makePhrase, normalize, phraseMatches, create, passes, isValidPending };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else (root.FG = root.FG || {}).challenge = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
