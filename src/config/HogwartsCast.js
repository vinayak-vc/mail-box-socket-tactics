/**
 * HogwartsCast.js
 * The optional Hogwarts look: the four houses and the characters a person on a computer can be (names and short roles
 * only). Used by the profile routes (GET/PUT /api/profile) and the Room chat (who is who, which house).
 *
 * The first character of each house is that house's default (given when someone picks a house and that name is free).
 */

const HOUSES = Object.freeze([
  { id: 'gryffindor', name: 'Gryffindor', animal: 'Lion', colors: { primary: '#7f0909', accent: '#d3a625' }, founder: 'Godric Gryffindor', traits: 'Bravery, daring, nerve' },
  { id: 'slytherin', name: 'Slytherin', animal: 'Serpent', colors: { primary: '#1a472a', accent: '#aaaaaa' }, founder: 'Salazar Slytherin', traits: 'Ambition, cunning, resourcefulness' },
  { id: 'ravenclaw', name: 'Ravenclaw', animal: 'Eagle', colors: { primary: '#0e1a40', accent: '#946b2d' }, founder: 'Rowena Ravenclaw', traits: 'Wit, learning, wisdom' },
  { id: 'hufflepuff', name: 'Hufflepuff', animal: 'Badger', colors: { primary: '#ecb939', accent: '#372e29' }, founder: 'Helga Hufflepuff', traits: 'Loyalty, patience, hard work' }
].map(h => Object.freeze({ ...h, colors: Object.freeze(h.colors) })));

// role is one of: Student | Professor | Founder | Ghost | Alumnus
const c = (name, role) => Object.freeze({ name, role });

const CAST = Object.freeze({
  gryffindor: Object.freeze([
    c('Harry Potter', 'Student'),
    c('Hermione Granger', 'Student'),
    c('Ron Weasley', 'Student'),
    c('Ginny Weasley', 'Student'),
    c('Neville Longbottom', 'Student'),
    c('Fred Weasley', 'Student'),
    c('George Weasley', 'Student'),
    c('Seamus Finnigan', 'Student'),
    c('Dean Thomas', 'Student'),
    c('Oliver Wood', 'Student'),
    c('Albus Dumbledore', 'Professor'),
    c('Minerva McGonagall', 'Professor'),
    c('Remus Lupin', 'Professor'),
    c('Rubeus Hagrid', 'Professor'),
    c('Sirius Black', 'Alumnus'),
    c('James Potter', 'Alumnus'),
    c('Godric Gryffindor', 'Founder'),
    c('Nearly Headless Nick', 'Ghost')
  ]),
  slytherin: Object.freeze([
    c('Severus Snape', 'Professor'),
    c('Draco Malfoy', 'Student'),
    c('Pansy Parkinson', 'Student'),
    c('Blaise Zabini', 'Student'),
    c('Theodore Nott', 'Student'),
    c('Vincent Crabbe', 'Student'),
    c('Gregory Goyle', 'Student'),
    c('Millicent Bulstrode', 'Student'),
    c('Marcus Flint', 'Student'),
    c('Horace Slughorn', 'Professor'),
    c('Tom Riddle', 'Alumnus'),
    c('Lucius Malfoy', 'Alumnus'),
    c('Narcissa Malfoy', 'Alumnus'),
    c('Bellatrix Lestrange', 'Alumnus'),
    c('Regulus Black', 'Alumnus'),
    c('Andromeda Tonks', 'Alumnus'),
    c('Salazar Slytherin', 'Founder'),
    c('The Bloody Baron', 'Ghost')
  ]),
  ravenclaw: Object.freeze([
    c('Luna Lovegood', 'Student'),
    c('Cho Chang', 'Student'),
    c('Padma Patil', 'Student'),
    c('Terry Boot', 'Student'),
    c('Michael Corner', 'Student'),
    c('Anthony Goldstein', 'Student'),
    c('Marietta Edgecombe', 'Student'),
    c('Roger Davies', 'Student'),
    c('Penelope Clearwater', 'Student'),
    c('Filius Flitwick', 'Professor'),
    c('Sybill Trelawney', 'Professor'),
    c('Quirinus Quirrell', 'Professor'),
    c('Gilderoy Lockhart', 'Alumnus'),
    c('Garrick Ollivander', 'Alumnus'),
    c('Rowena Ravenclaw', 'Founder'),
    c('The Grey Lady', 'Ghost'),
    c('Moaning Myrtle', 'Ghost')
  ]),
  hufflepuff: Object.freeze([
    c('Cedric Diggory', 'Student'),
    c('Hannah Abbott', 'Student'),
    c('Ernie Macmillan', 'Student'),
    c('Justin Finch-Fletchley', 'Student'),
    c('Susan Bones', 'Student'),
    c('Zacharias Smith', 'Student'),
    c('Eloise Midgen', 'Student'),
    c('Teddy Lupin', 'Student'),
    c('Pomona Sprout', 'Professor'),
    c('Nymphadora Tonks', 'Alumnus'),
    c('Newt Scamander', 'Alumnus'),
    c('Ted Tonks', 'Alumnus'),
    c('Helga Hufflepuff', 'Founder'),
    c('The Fat Friar', 'Ghost')
  ])
});

const THEMES = Object.freeze(['default', 'hogwarts']);
const HOUSE_IDS = Object.freeze(HOUSES.map(h => h.id));

/** 'Gryffindor' / 'gryffindor' -> 'gryffindor'; null when it is not one of the four houses */
function houseId(value) {
  const v = String(value || '').trim().toLowerCase();
  return HOUSE_IDS.includes(v) ? v : null;
}

/** The character's exact name when it belongs to that house (case and spacing forgiven), else null */
function characterIn(house, name) {
  const list = CAST[houseId(house)] || [];
  const want = String(name || '').trim().replace(/\s+/g, ' ').toLowerCase();
  const hit = list.find(x => x.name.toLowerCase() === want);
  return hit ? hit.name : null;
}

/** First character of the house whose name is not in `taken`; the house default when every name is used */
function freeCharacter(house, taken = []) {
  const list = CAST[houseId(house)] || [];
  const used = new Set((taken || []).map(t => String(t || '').toLowerCase()));
  const free = list.find(x => !used.has(x.name.toLowerCase()));
  return (free || list[0] || { name: null }).name;
}

/**
 * Checks a saved profile (local.json "profile" or one a computer sent with a chat message).
 * Returns { house, character, theme } or null when it is missing or not valid.
 */
function cleanProfile(p) {
  if (!p || typeof p !== 'object') return null;
  const house = houseId(p.house);
  const character = house ? characterIn(house, p.character) : null;
  if (!house || !character) return null;
  return { house, character, theme: THEMES.includes(p.theme) ? p.theme : 'default' };
}

/**
 * Applies a change from PUT /api/profile { house?, character?, theme? } to the current profile.
 * Rules: a house without a character gets the first free character of that house (kept when the house did not change
 * and the current character already belongs to it); a character must belong to the house; theme is default|hogwarts.
 * Throws an Error with statusCode 400 and a plain message when the change is not valid.
 */
function applyProfileChange(current, body, taken = []) {
  const bad = (msg) => { const e = new Error(msg); e.statusCode = 400; return e; };
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('Send the house, character or look to change.');
  for (const k of ['house', 'character', 'theme']) {
    if (body[k] !== undefined && body[k] !== null && typeof body[k] !== 'string') throw bad(`"${k}" must be text.`);
  }
  const cur = cleanProfile(current);
  let house = cur ? cur.house : null;
  let character = cur ? cur.character : null;
  let theme = cur ? cur.theme : 'default';

  if (body.house !== undefined && body.house !== null) {
    const h = houseId(body.house);
    if (!h) throw bad('Pick one of the four houses: Gryffindor, Slytherin, Ravenclaw or Hufflepuff.');
    if (h !== house) character = null; // a new house needs a character from that house
    house = h;
  }
  if (!house) throw bad('Pick a house first.');
  if (body.character !== undefined && body.character !== null && String(body.character).trim()) {
    const name = characterIn(house, body.character);
    const houseName = HOUSES.find(x => x.id === house).name;
    if (!name) throw bad(`"${String(body.character).slice(0, 60)}" is not one of the ${houseName} characters. Pick a name from the list.`);
    character = name;
  }
  if (!character) character = freeCharacter(house, taken);
  if (body.theme !== undefined && body.theme !== null) {
    if (!THEMES.includes(body.theme)) throw bad('The look must be "default" or "hogwarts".');
    theme = body.theme;
  }
  return { house, character, theme };
}

module.exports = { HOUSES, CAST, THEMES, HOUSE_IDS, houseId, characterIn, freeCharacter, cleanProfile, applyProfileChange };
