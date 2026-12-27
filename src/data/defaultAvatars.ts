export type AvatarGroupId =
  | 'female-child'
  | 'female-girl'
  | 'female-woman'
  | 'female-senior'
  | 'male-child'
  | 'male-boy'
  | 'male-man'
  | 'male-senior';

export interface DefaultAvatarItem {
  id: string;
  group: AvatarGroupId;
  label: string;
  tone: 1 | 2 | 3 | 4 | 5;
  src: string;
}

export interface DefaultAvatarGroupMeta {
  id: AvatarGroupId;
  labelEn: string;
  labelHi: string;
}

export const DEFAULT_AVATAR_GROUPS: readonly DefaultAvatarGroupMeta[] = [
  { id: 'female-child', labelEn: 'Girl (Kid)', labelHi: 'बच्ची' },
  { id: 'female-girl', labelEn: 'Young Woman', labelHi: 'युवती' },
  { id: 'female-woman', labelEn: 'Woman', labelHi: 'महिला' },
  { id: 'female-senior', labelEn: 'Senior Woman', labelHi: 'वरिष्ठ महिला' },
  { id: 'male-child', labelEn: 'Boy (Kid)', labelHi: 'बच्चा' },
  { id: 'male-boy', labelEn: 'Young Man', labelHi: 'युवक' },
  { id: 'male-man', labelEn: 'Man', labelHi: 'पुरुष' },
  { id: 'male-senior', labelEn: 'Senior Man', labelHi: 'वरिष्ठ पुरुष' },
];

export const DEFAULT_AVATARS: readonly DefaultAvatarItem[] = [
  // Female - 1 Child
  { id: 'f1-t1', group: 'female-child', label: 'Girl Kid · Tone 1', tone: 1, src: '/assets/aistudio/Female-1-Child-Tone01_15b391d3.png' },
  { id: 'f1-t2', group: 'female-child', label: 'Girl Kid · Tone 2', tone: 2, src: '/assets/aistudio/Female-1-Child-Tone02_3cc40092.png' },
  { id: 'f1-t3', group: 'female-child', label: 'Girl Kid · Tone 3', tone: 3, src: '/assets/aistudio/Female-1-Child-Tone03_dabbacb9.png' },
  { id: 'f1-t4', group: 'female-child', label: 'Girl Kid · Tone 4', tone: 4, src: '/assets/aistudio/Female-1-Child-Tone04_34235206.png' },
  { id: 'f1-t5', group: 'female-child', label: 'Girl Kid · Tone 5', tone: 5, src: '/assets/aistudio/Female-1-Child-Tone05_d68aa99e.png' },

  // Female - 2 Girl
  { id: 'f2-t1', group: 'female-girl', label: 'Young Woman · Tone 1', tone: 1, src: '/assets/aistudio/Female-2-Girl-Tone01_943f96c0.png' },
  { id: 'f2-t2', group: 'female-girl', label: 'Young Woman · Tone 2', tone: 2, src: '/assets/aistudio/Female-2-Girl-Tone02_13ed2c41.png' },
  { id: 'f2-t3', group: 'female-girl', label: 'Young Woman · Tone 3', tone: 3, src: '/assets/aistudio/Female-2-Girl-Tone03_b76a45e7.png' },
  { id: 'f2-t4', group: 'female-girl', label: 'Young Woman · Tone 4', tone: 4, src: '/assets/aistudio/Female-2-Girl-Tone04_757bf885.png' },
  { id: 'f2-t5', group: 'female-girl', label: 'Young Woman · Tone 5', tone: 5, src: '/assets/aistudio/Female-2-Girl-Tone05_4dc7053e.png' },

  // Female - 3 Woman
  { id: 'f3-t1', group: 'female-woman', label: 'Woman · Tone 1', tone: 1, src: '/assets/aistudio/Female-3-Woman-Tone01_94c64359.png' },
  { id: 'f3-t2', group: 'female-woman', label: 'Woman · Tone 2', tone: 2, src: '/assets/aistudio/Female-3-Woman-Tone02_95851c15.png' },
  { id: 'f3-t3', group: 'female-woman', label: 'Woman · Tone 3', tone: 3, src: '/assets/aistudio/Female-3-Woman-Tone03_b44bdcb6.png' },
  { id: 'f3-t4', group: 'female-woman', label: 'Woman · Tone 4', tone: 4, src: '/assets/aistudio/Female-3-Woman-Tone04_57a0e57e.png' },
  { id: 'f3-t5', group: 'female-woman', label: 'Woman · Tone 5', tone: 5, src: '/assets/aistudio/Female-3-Woman-Tone05_c8b97b1c.png' },

  // Female - 4 Senior
  { id: 'f4-t1', group: 'female-senior', label: 'Senior Woman · Tone 1', tone: 1, src: '/assets/aistudio/Female-4-Senior-Tone01_c2f07d2e.png' },
  { id: 'f4-t2', group: 'female-senior', label: 'Senior Woman · Tone 2', tone: 2, src: '/assets/aistudio/Female-4-Senior-Tone02_713b78fd.png' },
  { id: 'f4-t3', group: 'female-senior', label: 'Senior Woman · Tone 3', tone: 3, src: '/assets/aistudio/Female-4-Senior-Tone03_349b9b36.png' },
  { id: 'f4-t4', group: 'female-senior', label: 'Senior Woman · Tone 4', tone: 4, src: '/assets/aistudio/Female-4-Senior-Tone04_b74def46.png' },
  { id: 'f4-t5', group: 'female-senior', label: 'Senior Woman · Tone 5', tone: 5, src: '/assets/aistudio/Female-4-Senior-Tone05_269bc907.png' },

  // Male - 1 Child
  { id: 'm1-t1', group: 'male-child', label: 'Boy Kid · Tone 1', tone: 1, src: '/assets/aistudio/Male-1-Child-Tone01_380e99b7.png' },
  { id: 'm1-t2', group: 'male-child', label: 'Boy Kid · Tone 2', tone: 2, src: '/assets/aistudio/Male-1-Child-Tone02_2050da4b.png' },
  { id: 'm1-t3', group: 'male-child', label: 'Boy Kid · Tone 3', tone: 3, src: '/assets/aistudio/Male-1-Child-Tone03_74b8a44f.png' },
  { id: 'm1-t4', group: 'male-child', label: 'Boy Kid · Tone 4', tone: 4, src: '/assets/aistudio/Male-1-Child-Tone04_e0902888.png' },
  { id: 'm1-t5', group: 'male-child', label: 'Boy Kid · Tone 5', tone: 5, src: '/assets/aistudio/Male-1-Child-Tone05_c89be4b3.png' },

  // Male - 2 Boy
  { id: 'm2-t1', group: 'male-boy', label: 'Young Man · Tone 1', tone: 1, src: '/assets/aistudio/Male-2-Boy-Tone01_78321f86.png' },
  { id: 'm2-t2', group: 'male-boy', label: 'Young Man · Tone 2', tone: 2, src: '/assets/aistudio/Male-2-Boy-Tone02_ee7d1a73.png' },
  { id: 'm2-t3', group: 'male-boy', label: 'Young Man · Tone 3', tone: 3, src: '/assets/aistudio/Male-2-Boy-Tone03_10ff338f.png' },
  { id: 'm2-t4', group: 'male-boy', label: 'Young Man · Tone 4', tone: 4, src: '/assets/aistudio/Male-2-Boy-Tone04_de810495.png' },
  { id: 'm2-t5', group: 'male-boy', label: 'Young Man · Tone 5', tone: 5, src: '/assets/aistudio/Male-2-Boy-Tone05_c854b544.png' },

  // Male - 3 Man
  { id: 'm3-t1', group: 'male-man', label: 'Man · Tone 1', tone: 1, src: '/assets/aistudio/Male-3-Man-Tone01_b73df014.png' },
  { id: 'm3-t2', group: 'male-man', label: 'Man · Tone 2', tone: 2, src: '/assets/aistudio/Male-3-Man-Tone02_5f88f682.png' },
  { id: 'm3-t3', group: 'male-man', label: 'Man · Tone 3', tone: 3, src: '/assets/aistudio/Male-3-Man-Tone03_ab4a2b0d.png' },
  { id: 'm3-t4', group: 'male-man', label: 'Man · Tone 4', tone: 4, src: '/assets/aistudio/Male-3-Man-Tone04_9c325673.png' },
  { id: 'm3-t5', group: 'male-man', label: 'Man · Tone 5', tone: 5, src: '/assets/aistudio/Male-3-Man-Tone05_63f08f18.png' },

  // Male - 4 Senior
  { id: 'm4-t1', group: 'male-senior', label: 'Senior Man · Tone 1', tone: 1, src: '/assets/aistudio/Male-4-Senior-Tone01_b1dd3014.png' },
  { id: 'm4-t2', group: 'male-senior', label: 'Senior Man · Tone 2', tone: 2, src: '/assets/aistudio/Male-4-Senior-Tone02_0275840f.png' },
  { id: 'm4-t3', group: 'male-senior', label: 'Senior Man · Tone 3', tone: 3, src: '/assets/aistudio/Male-4-Senior-Tone03_e6cbacbd.png' },
  { id: 'm4-t4', group: 'male-senior', label: 'Senior Man · Tone 4', tone: 4, src: '/assets/aistudio/Male-4-Senior-Tone04_5a7e5919.png' },
  { id: 'm4-t5', group: 'male-senior', label: 'Senior Man · Tone 5', tone: 5, src: '/assets/aistudio/Male-4-Senior-Tone05_b8801a6e.png' },
];

export function isDefaultAvatarSrc(src: string | null | undefined): boolean {
  if (!src) return false;
  return DEFAULT_AVATARS.some((item) => item.src === src);
}
