const MINOR_WORDS = new Set([
  'de', 'del', 'la', 'las', 'el', 'los', 'y', 'e', 'o', 'u',
  'con', 'sin', 'en', 'a', 'al', 'para', 'por',
]);

const EXACT_BRANDS = new Map([
  ['xl', 'XL'],
  ['xxl', 'XXL'],
  ['bbq', 'BBQ'],
  ['pet', 'PET'],
  ['vip', 'VIP'],
  ['qr', 'QR'],
  ['gps', 'GPS'],
  ['iva', 'IVA'],
  ['cop', 'COP'],
  ['app', 'APP'],
  ['pwa', 'PWA'],
  ['bre-b', 'Bre-B'],
  ['whatsapp', 'WhatsApp'],
  ['tiktok', 'TikTok'],
  ['coca-cola', 'Coca-Cola'],
  ['postobon', 'Postobón'],
  ['postobón', 'Postobón'],
  ['burgerdog', 'BurgerDog'],
  ['dogburger', 'DogBurger'],
  ['salchiburger', 'SalchiBurger'],
  ['salchidog', 'SalchiDog'],
  ['pricesmart', 'PriceSmart'],
  ['d1', 'D1'],
  ['cj', 'CJ'],
  ['dr', 'DR'],
  ['jv', 'JV'],
  ['sas', 'S.A.S.'],
  ['s.a.s', 'S.A.S.'],
  ['s.a.s.', 'S.A.S.'],
  ['sa', 'S.A.'],
  ['s.a', 'S.A.'],
  ['s.a.', 'S.A.'],
]);

function capitalizeWordEs(word) {
  const lower = word.toLowerCase();
  return lower.replace(/[a-záéíóúñü]/i, (ch) => ch.toUpperCase());
}

function smartTitleCase(raw) {
  if (raw === null || raw === undefined) return '';
  const cleaned = String(raw).replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';

  const words = cleaned.split(' ');
  return words
    .map((word, idx) => {
      const lowerFull = word.toLowerCase();
      if (EXACT_BRANDS.has(lowerFull)) return EXACT_BRANDS.get(lowerFull);
      if (/^\d+(ra|da|ta|ma|va|na)$/i.test(word)) return word.toLowerCase();
      if (/^\d+$/.test(word)) return word;

      const matchPrefix = word.match(/^([^a-zA-Z0-9áéíóúÁÉÍÓÚñÑüÜ]*)(.*?)([^a-zA-Z0-9áéíóúÁÉÍÓÚñÑüÜ]*)$/);
      if (!matchPrefix) return capitalizeWordEs(word);
      const [, lead, core, trail] = matchPrefix;
      if (!core) return word;
      const coreLower = core.toLowerCase();
      if (EXACT_BRANDS.has(coreLower)) return `${lead}${EXACT_BRANDS.get(coreLower)}${trail}`;
      if (idx > 0 && MINOR_WORDS.has(coreLower) && !lead.includes('(')) return `${lead}${coreLower}${trail}`;
      return `${lead}${capitalizeWordEs(core)}${trail}`;
    })
    .join(' ');
}

function smartAddressCase(raw) {
  if (raw === null || raw === undefined) return '';
  const cleaned = String(raw).replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';

  return cleaned
    .split(' ')
    .map((token, idx) => {
      if (/^#?\d+[a-zA-Z](-\d+)?$/.test(token)) return token.toUpperCase();
      if (/^[a-zA-Z]$/.test(token)) {
        const lower = token.toLowerCase();
        if (idx > 0 && ['y', 'e', 'o', 'a'].includes(lower)) return lower;
        return token.toUpperCase();
      }
      const lower = token.toLowerCase();
      if (idx > 0 && MINOR_WORDS.has(lower)) return lower;
      return capitalizeWordEs(token);
    })
    .join(' ');
}

function smartSentenceCase(raw) {
  if (raw === null || raw === undefined) return '';
  const cleaned = String(raw).replace(/[ \t]+/g, ' ').trim();
  if (!cleaned) return '';

  const letters = cleaned.replace(/[^a-zA-ZáéíóúÁÉÍÓÚñÑüÜ]/g, '');
  let base = cleaned;
  if (letters.length > 4 && letters === letters.toUpperCase()) {
    base = cleaned.toLowerCase();
  }

  return base
    .replace(/(^\s*[a-záéíóúñü])|([.!?]\s+[a-záéíóúñü])/g, (match) => match.toUpperCase())
    .replace(/\bbbq\b/gi, 'BBQ');
}

module.exports = {
  smartTitleCase,
  smartAddressCase,
  smartSentenceCase,
};
