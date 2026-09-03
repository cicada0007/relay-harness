/**
 * The Relay mark: a carabiner, rendered in half-block characters.
 *
 * Source of truth: install.sh's relay_logo_line() carries these exact six
 * 32-column lines (rows 4-9), rendered from apps/web/public/uploads/relay-logo.png
 * by scripts/render-logo.py's half-block encoding — two pixel rows per character.
 * Every line is padded to exactly 32 columns so callers can treat the mark as a
 * fixed-width block.
 */

/** 6 rows x 32 cols. The carabiner, splash-ready. */
export const RELAY_MARK = `   ▄▄██████████████████████▄▄   
 ▄██▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀██▄ 
▄██                          ▀█▄
▀██                          ▄█▀
 ▀██▄                      ▄██▀ 
   ▀▀████████  ▀▀  ████████▀▀   `;
