/**
 * Wording that says or hints that a place is home (#404). Broad on purpose: a
 * false match costs a post only its map location, a miss can mark a dwelling.
 */
const HOME_HINT = new RegExp(
  [
    // The building and what is around it.
    String.raw`\b(?:home|homes|homeward|homebound|house|houses|apartment|condo|cottage|residence|dwelling)\b`,
    String.raw`\bdoor(?:s|step|steps|way|ways|mat)?\b`,
    String.raw`\b(?:driveway|porch|stoop|garage|carport|mailbox|letterbox|backyard|yard|cul-de-sac)\b`,
    String.raw`\b(?:front|back|garden) (?:gate|steps|garden|lawn|walk)\b`,
    // Belonging.
    String.raw`\b(?:my|our|own) (?:(?:own|front|back|little|quiet) )?(?:place|street|road|lane|block|building|corner|gate|bed|bedroom|couch|sofa|kitchen|roof|garden|lawn|land|property|town|part of town|side of town|hill|neck of the woods)\b`,
    String.raw`\bneighbou?r(?:s|hood|hoods|ing)?\b`,
    String.raw`\b(?:i|we) (?:live|lived|reside|sleep)\b`,
    String.raw`\b(?:i|we)(?:'ve|'d| have| had)? (?:moved in|settled in)\b`,
    // Leaving or reaching where one sleeps.
    String.raw`\b(?:out of|into|back in|back to|from|left|to) bed\b`,
    String.raw`\b(?:kitchen|bedroom|living room|front room)\b`,
  ].join("|"),
  "i",
);

/** The first wording in `texts` that says or hints that a place is home, or undefined. */
export function homeHint(...texts: readonly string[]): string | undefined {
  for (const text of texts) {
    const plain = text
      .normalize("NFKC")
      .replace(/[\u2018\u2019]/g, "'")
      .replace(/\s+/g, " ");
    const match = HOME_HINT.exec(plain);
    if (match) return match[0].toLowerCase();
  }
  return undefined;
}

/**
 * Rewords the two door phrases the writer keeps using against its instructions
 * (#404), so that a plain run does not lose its map location to `homeHint`.
 */
export function withoutDoors(text: string): string {
  return text
    .replace(/\b(out)(?: of| through)? the (?:front )?door\b/gi, "$1")
    .replace(/\bdoor[ -]to[ -]door\b/gi, "start to finish");
}
