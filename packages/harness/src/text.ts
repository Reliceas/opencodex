const ANSI_ESCAPE_PATTERN =
  /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[PX^_].*?(?:\u001b\\)|[@-Z\\-_])/gu

export function plainText(value: string) {
  return value
    .replace(ANSI_ESCAPE_PATTERN, "")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, "")
}
