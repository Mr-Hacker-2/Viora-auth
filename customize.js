/* Viora Characters & Themes: the shop catalog and each account's collection.

   Storage
   - customize/<sha256(email)>.json   owned characters, accessories and themes, plus what is equipped

   Trust
   Prices, rarity and ownership live only on the server. The browser sends an item id; this module looks up the
   real price, checks the balance in the Rewards state, and deducts points inside the same per-account Rewards
   lock. A browser cannot set a balance, a price or an owned item.

   Idempotency
   Buying an owned item is refused (409) before any points move, so a retry can never charge twice. Equipping is
   free and only accepts items the account already owns.

   Free defaults
   Every account owns and can equip the Nova character and the Classic theme. Accessories start unequipped. */
import crypto from 'node:crypto';

export const CUSTOMIZE_PREFIX = 'customize/';
export const CUSTOMIZE_VERSION = 1;
export const DEFAULT_CHARACTER = 'nova';
export const FREE_THEME = null;

export const customizeKey = email => CUSTOMIZE_PREFIX + crypto.createHash('sha256').update(String(email || '').trim().toLowerCase()).digest('hex') + '.json';

export const CATEGORIES = [
  { id: 'future', label: 'Futuristic' },
  { id: 'robots', label: 'Robots & androids' },
  { id: 'cute', label: 'Cute' },
  { id: 'fantasy', label: 'Fantasy' },
  { id: 'scifi', label: 'Sci-fi' },
  { id: 'legendary', label: 'Exclusive & legendary' }
];

export const SLOTS = [
  { id: 'hat', label: 'Hats & caps' },
  { id: 'glasses', label: 'Glasses' },
  { id: 'headphones', label: 'Headphones' },
  { id: 'mask', label: 'Masks' },
  { id: 'hair', label: 'Hairstyles' },
  { id: 'outfit', label: 'Clothing' },
  { id: 'wings', label: 'Wings' },
  { id: 'back', label: 'Back gear' },
  { id: 'shoes', label: 'Shoes' },
  { id: 'aura', label: 'Auras' },
  { id: 'effect', label: 'Effects' },
  { id: 'background', label: 'Backgrounds' }
];

const character = (id, name, category, rarity, price, description, art, extra = {}) => ({
  id, name, kind: 'characters', category, rarity, price, description, art, ...extra
});
const accessory = (id, name, slot, rarity, price, description, art, extra = {}) => ({
  id, name, kind: 'accessories', category: slot, slot, rarity, price, description, art, ...extra
});
const theme = (id, name, rarity, price, description, vars, extra = {}) => ({
  id, name, kind: 'themes', category: 'themes', rarity, price, description, vars, ...extra
});

export const CHARACTERS = [
  character('nova', 'Nova', 'future', 'Common', 0, 'The first Viora companion. A calm guide with a violet glow.', { species: 'human', skin: '#f3c9a6', hair: '#3b2a66', hairStyle: 'bob', outfit: '#6b5bff', outfitStyle: 'jacket', eyes: '#7a58ff', accent: '#8b6bff', face: 'smile' }),
  character('pulse', 'Pulse', 'future', 'Rare', 120, 'A neon runner who thinks at the speed of the city grid.', { species: 'human', skin: '#c98d6b', hair: '#00e5ff', hairStyle: 'spiky', outfit: '#0f2740', outfitStyle: 'suit', eyes: '#00e5ff', accent: '#00c2ff', face: 'grin' }),
  character('orbit', 'Orbit', 'future', 'Epic', 300, 'A quiet explorer built for long trips between worlds.', { species: 'human', skin: '#e8b894', hair: '#c0c8ff', hairStyle: 'long', outfit: '#2a2f6b', outfitStyle: 'armor', eyes: '#9db4ff', accent: '#7f9bff', face: 'calm' }, { featured: true }),
  character('bolt', 'Bolt', 'robots', 'Common', 60, 'A small helper bot with a bright antenna and a big heart.', { species: 'robot', skin: '#b8c2d6', hair: '#7d89a3', hairStyle: 'none', outfit: '#4a5568', outfitStyle: 'armor', eyes: '#6ee7ff', accent: '#6ee7ff', face: 'grin', extra: 'antenna' }),
  character('kilo', 'Kilo', 'robots', 'Rare', 150, 'A chrome android that keeps every promise and every file.', { species: 'robot', skin: '#cfd6e4', hair: '#9aa6bd', hairStyle: 'none', outfit: '#5b6bff', outfitStyle: 'armor', eyes: '#ff5bd0', accent: '#ff5bd0', face: 'calm', extra: 'antenna' }),
  character('vega', 'Vega', 'robots', 'Epic', 340, 'A heavy mech with a soft voice and a strong shield.', { species: 'robot', skin: '#9aa6bd', hair: '#697386', hairStyle: 'none', outfit: '#2f3b55', outfitStyle: 'armor', eyes: '#ffb454', accent: '#ffb454', face: 'grin', extra: 'horns' }, { featured: true }),
  character('momo', 'Momo', 'cute', 'Common', 50, 'A pink cat who brings snacks and good ideas.', { species: 'cat', skin: '#ffd6e7', hair: '#ff9ec4', hairStyle: 'bun', outfit: '#ff7eb6', outfitStyle: 'hoodie', eyes: '#7a3b5a', accent: '#ff7eb6', face: 'smile', extra: 'ears' }),
  character('bibi', 'Bibi', 'cute', 'Rare', 130, 'A soft bunny with a love for stories and warm tea.', { species: 'bunny', skin: '#fff0f5', hair: '#c7b3ff', hairStyle: 'long', outfit: '#b39dff', outfitStyle: 'dress', eyes: '#6b4fbb', accent: '#b39dff', face: 'smile', extra: 'ears' }),
  character('poppy', 'Poppy', 'cute', 'Epic', 280, 'A brave little bear in a bright orange hoodie.', { species: 'bear', skin: '#e8b78a', hair: '#8a5a3b', hairStyle: 'short', outfit: '#ffb454', outfitStyle: 'hoodie', eyes: '#5a3b2a', accent: '#ffb454', face: 'grin', extra: 'ears' }),
  character('aria', 'Aria', 'fantasy', 'Rare', 140, 'A forest elf who listens to trees and remembers their names.', { species: 'elf', skin: '#f1c9a5', hair: '#a8e6cf', hairStyle: 'long', outfit: '#2f7a67', outfitStyle: 'robe', eyes: '#3ba58a', accent: '#4fd1b0', face: 'calm', extra: 'ears' }),
  character('fable', 'Fable', 'fantasy', 'Epic', 320, 'A mage who keeps spells in the margins of old books.', { species: 'mage', skin: '#e8b894', hair: '#f2f2ff', hairStyle: 'long', outfit: '#6b4fbb', outfitStyle: 'robe', eyes: '#b39dff', accent: '#b39dff', face: 'smile', extra: 'halo' }),
  character('drake', 'Drake', 'fantasy', 'Legendary', 600, 'A young dragon with a hoard of helpful facts.', { species: 'dragon', skin: '#7ed9a0', hair: '#2f7a67', hairStyle: 'none', outfit: '#1f4d3f', outfitStyle: 'armor', eyes: '#ffd166', accent: '#7ed9a0', face: 'grin', extra: 'horns' }, { featured: true }),
  character('echo', 'Echo', 'scifi', 'Rare', 160, 'A visitor from a quiet moon who repeats only what matters.', { species: 'alien', skin: '#a6f0e0', hair: '#3b7a8a', hairStyle: 'none', outfit: '#1c4b66', outfitStyle: 'suit', eyes: '#0b2b3a', accent: '#5eead4', face: 'calm', extra: 'antenna' }),
  character('rift', 'Rift', 'scifi', 'Epic', 360, 'A time traveller who always arrives one minute early.', { species: 'human', skin: '#d9a27f', hair: '#5b3bff', hairStyle: 'spiky', outfit: '#1b1440', outfitStyle: 'jacket', eyes: '#9d7bff', accent: '#7c5cff', face: 'calm' }),
  character('zenith', 'Zenith', 'scifi', 'Legendary', 650, 'A cosmic guardian made of starlight and old code.', { species: 'cosmic', skin: '#c7d2fe', hair: '#818cf8', hairStyle: 'long', outfit: '#1e1b4b', outfitStyle: 'armor', eyes: '#e0e7ff', accent: '#818cf8', face: 'calm', extra: 'halo' }),
  character('aurora', 'Aurora', 'legendary', 'Legendary', 700, 'A light spirit that paints the sky when you have a good idea.', { species: 'spirit', skin: '#d9fff4', hair: '#7ef0d0', hairStyle: 'long', outfit: '#0f766e', outfitStyle: 'robe', eyes: '#34d399', accent: '#5eead4', face: 'smile', extra: 'halo' }, { featured: true }),
  character('oni', 'Oni', 'legendary', 'Legendary', 750, 'A cyber samurai with a red mask and a strict code.', { species: 'samurai', skin: '#e8b894', hair: '#1b1b2b', hairStyle: 'spiky', outfit: '#3a1020', outfitStyle: 'armor', eyes: '#ff4d6d', accent: '#ff4d6d', face: 'grin', extra: 'horns' }, { limited: true }),
  character('infinity', 'Infinity', 'legendary', 'Legendary', 900, 'A galaxy guardian from the edge of the Viora universe.', { species: 'cosmic', skin: '#c4b5fd', hair: '#f0abfc', hairStyle: 'long', outfit: '#2e1065', outfitStyle: 'robe', eyes: '#f5d0fe', accent: '#e879f9', face: 'calm', extra: 'halo' }, { featured: true, limited: true })
];

export const ACCESSORIES = [
  accessory('cap', 'Viora Cap', 'hat', 'Common', 30, 'A soft violet cap with the Viora mark.', { style: 'cap', color: '#6b5bff', color2: '#c7b3ff' }),
  accessory('crown', 'Star Crown', 'hat', 'Epic', 200, 'A floating crown for the ruler of the chat.', { style: 'crown', color: '#ffd166', color2: '#fff2b3' }),
  accessory('shades', 'Night Shades', 'glasses', 'Common', 40, 'Cool black glasses that hide your next question.', { style: 'shades', color: '#15151f', color2: '#6ee7ff' }),
  accessory('visor', 'Pulse Visor', 'glasses', 'Rare', 90, 'A glowing visor that reads the room in numbers.', { style: 'visor', color: '#00e5ff', color2: '#0f2740' }),
  accessory('buds', 'Neon Buds', 'headphones', 'Rare', 60, 'Tiny wireless buds with a pink light.', { style: 'buds', color: '#ff7eb6', color2: '#ffd6e7' }),
  accessory('studio', 'Studio Headset', 'headphones', 'Epic', 110, 'Big studio headphones for deep focus.', { style: 'studio', color: '#b39dff', color2: '#1b1440' }),
  accessory('halfmask', 'Half Mask', 'mask', 'Common', 50, 'A light silver mask for mystery and dust.', { style: 'half', color: '#c0c8d8', color2: '#7d89a3' }),
  accessory('onimask', 'Oni Mask', 'mask', 'Epic', 180, 'A red mask with white tusks and a serious stare.', { style: 'oni', color: '#ff4d6d', color2: '#fff0f5' }),
  accessory('bob', 'Cloud Bob', 'hair', 'Common', 40, 'A soft lavender bob that stays perfect all day.', { style: 'bob', color: '#c7b3ff', color2: '#8b6bff' }),
  accessory('flamehair', 'Flame Hair', 'hair', 'Epic', 150, 'Hair that burns bright orange, but never hot.', { style: 'flame', color: '#ff7a45', color2: '#ffd166' }),
  accessory('hoodie', 'Creator Hoodie', 'outfit', 'Common', 50, 'A comfy violet hoodie for long sessions.', { style: 'hoodie', color: '#6b5bff', color2: '#c7b3ff' }),
  accessory('royal', 'Royal Coat', 'outfit', 'Epic', 220, 'A gold-trimmed coat for special occasions.', { style: 'royal', color: '#b8860b', color2: '#fff2b3' }),
  accessory('armor', 'Nova Armor', 'outfit', 'Epic', 190, 'A light chest plate with a bright energy core.', { style: 'armor', color: '#c0c8d8', color2: '#6ee7ff' }),
  accessory('pixie', 'Pixie Wings', 'wings', 'Rare', 120, 'Small glowing wings that hum when you are happy.', { style: 'pixie', color: '#a6f0e0', color2: '#5eead4' }),
  accessory('pack', 'Orbit Pack', 'back', 'Rare', 140, 'A little space pack with two bright thrusters.', { style: 'pack', color: '#6b5bff', color2: '#00e2ff' }),
  accessory('boots', 'Comet Boots', 'shoes', 'Rare', 90, 'Chunky boots with a warm glow under each step.', { style: 'boots', color: '#ff7a45', color2: '#ffd166' }),
  accessory('cyberwings', 'Cyber Wings', 'wings', 'Legendary', 350, 'Wide light wings with a neon blue frame.', { style: 'cyber', color: '#00e5ff', color2: '#7c5cff' }),
  accessory('glow', 'Soft Glow', 'aura', 'Rare', 80, 'A warm halo of violet light.', { style: 'glow', color: '#8b6bff', color2: '#c7b3ff' }),
  accessory('plasma', 'Plasma Aura', 'aura', 'Epic', 260, 'A crackling pink field of power.', { style: 'plasma', color: '#ff5bd0', color2: '#7c5cff' }),
  accessory('sparkles', 'Sparkle Trail', 'effect', 'Rare', 90, 'Little stars that follow every good answer.', { style: 'sparkles', color: '#ffd166', color2: '#fff2b3' }),
  accessory('orbitrings', 'Orbit Rings', 'effect', 'Epic', 240, 'Three mint rings that circle the character.', { style: 'orbit', color: '#5eead4', color2: '#0f766e' }),
  accessory('sunsetbg', 'Sunset Sky', 'background', 'Common', 70, 'A warm sunset behind your companion.', { style: 'sunset', color: '#ff7a45', color2: '#ff3d7f' }),
  accessory('nebula', 'Nebula Field', 'background', 'Epic', 200, 'A deep space cloud of violet and blue.', { style: 'nebula', color: '#7c5cff', color2: '#00c2ff' })
];

export const THEMES = [
  theme('midnight', 'Midnight Dark', 'Rare', 60, 'Deep blue-black panels with a soft violet light.', { bg: '#090b12', panel: '#10131f', raised: '#181c2d', line: '#272c44', text: '#f2f3fa', muted: '#a6aac2', accent: '#8b7bff', accent2: '#5577ff', onAccent: '#ffffff' }),
  theme('cyberpunk', 'Cyberpunk', 'Epic', 100, 'Hot pink and electric cyan over a dark city.', { bg: '#0b0714', panel: '#140d22', raised: '#241435', line: '#3b2355', text: '#fdf3ff', muted: '#c3a6d8', accent: '#ff2fb9', accent2: '#00e5ff', onAccent: '#12000c' }),
  theme('neonblue', 'Neon Blue', 'Epic', 90, 'Cold blue light with clean glass panels.', { bg: '#050b14', panel: '#0a1422', raised: '#102033', line: '#1d3550', text: '#eaf6ff', muted: '#8fb3cc', accent: '#2ea8ff', accent2: '#00e5d0', onAccent: '#001018' }),
  theme('purplegalaxy', 'Purple Galaxy', 'Epic', 120, 'A violet nebula with pink starlight.', { bg: '#0c0718', panel: '#150d26', raised: '#211338', line: '#342050', text: '#f8f1ff', muted: '#c0a8dd', accent: '#a855f7', accent2: '#ec4899', onAccent: '#ffffff' }),
  theme('amoled', 'AMOLED Black', 'Rare', 80, 'True black panels for pure contrast and less power.', { bg: '#000000', panel: '#050505', raised: '#0d0d0d', line: '#1f1f1f', text: '#f5f5f5', muted: '#9a9a9a', accent: '#7c5cff', accent2: '#22d3ee', onAccent: '#ffffff' }),
  theme('auroratheme', 'Aurora', 'Epic', 140, 'Green and blue light over a polar night.', { bg: '#04110f', panel: '#081b17', raised: '#0f2a24', line: '#1d443b', text: '#edfff9', muted: '#9bd0c2', accent: '#35e0b0', accent2: '#6aa8ff', onAccent: '#001410' }),
  theme('sunset', 'Sunset', 'Epic', 100, 'Orange and rose light at the end of the day.', { bg: '#1a0f14', panel: '#241318', raised: '#341a21', line: '#4d2730', text: '#fff1e8', muted: '#d6a99c', accent: '#ff7a45', accent2: '#ff3d7f', onAccent: '#1a0a06' }),
  theme('minimalist', 'Minimalist', 'Rare', 60, 'Quiet white space with one indigo accent.', { bg: '#f7f7f9', panel: '#ffffff', raised: '#efeff3', line: '#e3e3ea', text: '#17171f', muted: '#6b6b78', accent: '#5b5bd6', accent2: '#8b5cf6', onAccent: '#ffffff' }),
  theme('futuristic', 'Futuristic', 'Legendary', 150, 'A clean starship console in cyan and violet.', { bg: '#050a12', panel: '#0a121e', raised: '#111d2d', line: '#1d3046', text: '#eaf6ff', muted: '#8fb3cc', accent: '#00d4ff', accent2: '#8b5cf6', onAccent: '#001018' })
];

export const CATALOG = { characters: CHARACTERS, accessories: ACCESSORIES, themes: THEMES };
const ALL_ITEMS = [...CHARACTERS, ...ACCESSORIES, ...THEMES];
const ITEM_BY_ID = new Map(ALL_ITEMS.map(item => [item.id, item]));
const SLOT_IDS = new Set(SLOTS.map(slot => slot.id));

export const findItem = id => ITEM_BY_ID.get(String(id || '')) || null;
export const isSlot = slot => SLOT_IDS.has(String(slot || ''));

export class CustomizeError extends Error {
  constructor(status, code, message, extra = {}) { super(message); this.status = status; this.code = code; this.extra = extra; }
}

export function emptyState(email, nowIso) {
  return {
    version: CUSTOMIZE_VERSION, email,
    owned: { characters: [DEFAULT_CHARACTER], accessories: [], themes: [] },
    equipped: { character: DEFAULT_CHARACTER, theme: FREE_THEME, accessories: {} },
    createdAt: nowIso, updatedAt: nowIso
  };
}

/** Keeps only real items that belong to the matching kind, and repairs equipped choices. */
export function cleanState(raw, email, nowIso) {
  const state = emptyState(email, nowIso);
  const source = raw && typeof raw === 'object' ? raw : {};
  for (const kind of ['characters', 'accessories', 'themes']) {
    const ids = Array.isArray(source.owned?.[kind]) ? source.owned[kind] : [];
    const valid = [...new Set(ids.filter(id => ITEM_BY_ID.get(id)?.kind === kind))];
    if (kind === 'characters' && !valid.includes(DEFAULT_CHARACTER)) valid.unshift(DEFAULT_CHARACTER);
    state.owned[kind] = valid;
  }
  const character = source.equipped?.character;
  if (ITEM_BY_ID.get(character)?.kind === 'characters' && state.owned.characters.includes(character)) state.equipped.character = character;
  const theme = source.equipped?.theme;
  if (theme === null || theme === undefined) state.equipped.theme = FREE_THEME;
  else if (ITEM_BY_ID.get(theme)?.kind === 'themes' && state.owned.themes.includes(theme)) state.equipped.theme = theme;
  const worn = source.equipped?.accessories && typeof source.equipped.accessories === 'object' ? source.equipped.accessories : {};
  for (const [slot, id] of Object.entries(worn)) {
    const item = ITEM_BY_ID.get(id);
    if (item?.kind === 'accessories' && item.slot === slot && state.owned.accessories.includes(id)) state.equipped.accessories[slot] = id;
  }
  if (typeof source.createdAt === 'string') state.createdAt = source.createdAt;
  return state;
}

export function createCustomizeService({ getJson, putJson, rewards, now = () => Date.now(), ready = () => true, log = console } = {}) {
  if (!rewards || typeof rewards.withLock !== 'function') throw new Error('customize needs the rewards service');
  const load = async email => cleanState(await getJson(customizeKey(email)), email, new Date(now()).toISOString());
  const save = async state => { state.updatedAt = new Date(now()).toISOString(); await putJson(customizeKey(state.email), state); };

  function view(state, points) {
    return {
      points,
      catalog: CATALOG,
      categories: CATEGORIES,
      slots: SLOTS,
      owned: state.owned,
      equipped: state.equipped,
      defaults: { character: DEFAULT_CHARACTER, theme: FREE_THEME },
      serverTime: new Date(now()).toISOString()
    };
  }

  /** Read the account's collection and its live Viora Points balance. Nothing is written. */
  async function status(email) {
    return rewards.withLock(email, async () => {
      const state = await load(email);
      return view(state, await rewards.balanceLocked(email));
    });
  }

  /** Buy one catalog item. Prices and ownership are checked under the same lock as the points change. */
  async function buy(email, itemId) {
    const item = findItem(itemId);
    if (!item) throw new CustomizeError(404, 'unknown_item', 'That item does not exist.');
    if (!(item.price > 0)) throw new CustomizeError(400, 'free_item', 'This item is already free.');
    return rewards.withLock(email, async () => {
      const state = await load(email);
      if (state.owned[item.kind].includes(item.id)) throw new CustomizeError(409, 'already_owned', 'You already own this item.', { itemId: item.id });
      const points = await rewards.balanceLocked(email);
      if (points < item.price) throw new CustomizeError(402, 'not_enough_points', 'This item costs ' + item.price + ' Viora Points. You have ' + points + '.', { itemId: item.id, price: item.price, points });
      const left = await rewards.debitLocked(email, item.price);
      state.owned[item.kind].push(item.id);
      try { await save(state); }
      catch (error) {
        try { await rewards.creditLocked(email, item.price); }
        catch (refundError) { log.error('[customize] could not refund points after a failed save:', refundError?.message || refundError); }
        throw error;
      }
      return view(state, left);
    });
  }

  /** Equip an owned character, theme or accessory. Passing a null item id removes that accessory slot. */
  async function equip(email, { kind, itemId = null, slot = null } = {}) {
    return rewards.withLock(email, async () => {
      const state = await load(email);
      if (kind === 'character') {
        const id = itemId || DEFAULT_CHARACTER;
        if (findItem(id)?.kind !== 'characters') throw new CustomizeError(404, 'unknown_character', 'That character does not exist.');
        if (!state.owned.characters.includes(id)) throw new CustomizeError(403, 'not_owned', 'Unlock this character before you equip it.');
        state.equipped.character = id;
      } else if (kind === 'theme') {
        const id = itemId === null || itemId === '' ? null : itemId;
        if (id !== null) {
          if (findItem(id)?.kind !== 'themes') throw new CustomizeError(404, 'unknown_theme', 'That theme does not exist.');
          if (!state.owned.themes.includes(id)) throw new CustomizeError(403, 'not_owned', 'Unlock this theme before you apply it.');
        }
        state.equipped.theme = id;
      } else if (kind === 'accessory') {
        if (itemId === null || itemId === '') {
          if (!isSlot(slot)) throw new CustomizeError(400, 'unknown_slot', 'Choose a valid accessory slot.');
          delete state.equipped.accessories[slot];
        } else {
          const item = findItem(itemId);
          if (item?.kind !== 'accessories') throw new CustomizeError(404, 'unknown_accessory', 'That accessory does not exist.');
          if (!state.owned.accessories.includes(item.id)) throw new CustomizeError(403, 'not_owned', 'Unlock this accessory before you equip it.');
          state.equipped.accessories[item.slot] = item.id;
        }
      } else return Promise.reject(new CustomizeError(400, 'unknown_kind', 'Choose character, theme or accessory.'));
      await save(state);
      return view(state, await rewards.balanceLocked(email));
    });
  }

  return { ready, status, buy, equip };
}
