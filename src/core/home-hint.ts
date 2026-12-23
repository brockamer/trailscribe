/**
 * Wording that says or hints that a place is home (#404). Broad on purpose: a
 * false match costs a post only its map location, a miss can mark a dwelling.
 */
const HOME_HINT = new RegExp(
  [
    // The building and what is around it.
    String.raw`\b(?:home(?! stretch\b)|homes|homeward|homebound|hometown|house|houses|farmhouse|townhouse|bungalow|apartment|condo|cottage|residence|dwelling)\b`,
    String.raw`\b(?:back)?door(?:s|step|steps|way|ways|mat|bell)?\b`,
    String.raw`\b(?:driveway|porch|stoop|garage|carport|mailbox|letterbox|backyard|yard|patio|balcony|household|housemates?|cul[- ]de[- ]sac)\b`,
    String.raw`\b(?:front|back|garden) (?:gate|step|steps|path|garden|lawn|walk|window)\b`,
    // Belonging.
    String.raw`\b(?:my|our|own) (?:(?:own|front|back|little|quiet) )?(?:place|street|road|lane|block|building|corner|gate|bed|bedroom|bathroom|room|couch|sofa|kitchen|roof|garden|lawn|land|property|town|flat|cabin|village|city|part of town|side of town|hill|neck of the woods)\b`,
    String.raw`\bneighbou?r(?:s|hood|hoods|ing)?\b`,
    String.raw`\b(?:the|my|our) (?:usual|regular|daily|local) (?:start|loop|route|run|walk|ride|lap|streets?)\b`,
    String.raw`\b(?:a?round|up|down) the block\b|\bjust a?round the corner\b`,
    String.raw`\b(?:back|over|round|around) (?:at|to) (?:mine|ours)\b`,
    String.raw`\b(?:i|we)(?:'ve|'d| have| had)? (?:(?:just|still|only) )?(?:live|lived|reside|sleep|slept|moved in|settled in)\b`,
    String.raw`\b(?:i'm|i am|we're|we are) (?:(?:still|now) )?(?:living|staying)\b`,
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
 * `text` without the place names the post was given, so that a place called
 * after a door or a mailbox does not hide the pin of every post from there.
 * A one-word name, or one written in lower case, stays in: it could be the hint.
 */
export function withoutPlaces(text: string, places: readonly (string | undefined)[]): string {
  let out = text;
  for (const place of places) {
    for (const name of [place, place?.split(",")[0]]) {
      const plain = name?.trim() ?? "";
      if (!plain.includes(" ")) continue;
      const literal = plain.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      out = out.replace(new RegExp(String.raw`\b${literal}\b`, "g"), " ");
    }
  }
  return out;
}

/** A clock time or a time of day. A number that starts an address is not one. */
const TIME = String.raw`(?:\d{1,2}(?::\d\d)?(?![\d:])(?! (?!(?:am|pm|and|on|in|with|under|for|into)\b)\w)|(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|half past|quarter|first light|light|dawn|sunrise|sunup|noon|midnight)\b)`;

const OUT_THE_DOOR = new RegExp(
  String.raw`(^|[.!?,;:]\s+|\n|\b(?:was|were|went|got|headed) )(out) the (?:front )?door` +
    String.raw`(?= (?:(?:just|a little|a bit|shortly|soon) )?(?:at|by|around|before|after|past) ${TIME}` +
    String.raw`| (?:early|late) in the (?:morning|afternoon|evening|day)\b|[.!?]|\s*\n|\s*$)`,
  "gi",
);

/**
 * Rewords the two door phrases the writer keeps using against its instructions
 * (#404), so that a plain run does not lose its map location to `homeHint`.
 * Only where the sentence still reads and says no more about the place: "out
 * the door" opening a clause, before a time or the end; "door to door" after a
 * time or distance. Any other wording stays, and `homeHint` finds it.
 */
export function withoutDoors(text: string): string {
  return text
    .replace(OUT_THE_DOOR, "$1$2")
    .replace(
      /\b((?:minutes?|hours?|miles?),? )door[ -]to[ -]door\b(?! (?:to|of)\b)/gi,
      "$1start to finish",
    );
}
