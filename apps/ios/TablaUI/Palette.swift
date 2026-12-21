import SwiftUI

// ThemeSchemaV1 roles in desktop order, from packages/shared-schema/src/theme.ts.
struct Palette {
  let name: String, dark: [Int], light: [Int]
  static let presets = [
    Palette(
      name: "Workona Slate",
      dark: [
        0x2A2E38, 0x1F2023, 0x151618, 0x25272C, 0xECEDF0, 0xA1A6B1, 0x33363E, 0x7F8CFF, 0x0E1030,
      ],
      light: [
        0xE9ECF2, 0xF5F6F8, 0xFFFFFF, 0xFFFFFF, 0x1C1F26, 0x525865, 0xDFE2E8, 0x4B57D1, 0xFFFFFF,
      ]),
    Palette(
      name: "Warm Studio",
      dark: [
        0x2B241F, 0x1E1A17, 0x16130F, 0x2C2520, 0xF2EADF, 0xB8AA9A, 0x3B322A, 0xE3A857, 0x241706,
      ],
      light: [
        0xEFE6DA, 0xF8F3EC, 0xFFFDF9, 0xFFFFFF, 0x2A221B, 0x5B4F44, 0xE3D8CA, 0xA85F12, 0xFFFFFF,
      ]),
    Palette(
      name: "Crisp Monochrome",
      dark: [
        0x0F0F10, 0x141415, 0x0A0A0B, 0x1C1C1E, 0xF4F4F5, 0xA3A3A8, 0x2A2A2D, 0xF4F4F5, 0x0A0A0B,
      ],
      light: [
        0xF6F6F7, 0xFFFFFF, 0xFFFFFF, 0xFFFFFF, 0x0B0B0C, 0x5C5C63, 0xE4E4E7, 0x0B0B0C, 0xFFFFFF,
      ]),
    Palette(
      name: "Clawd Terracotta",
      dark: [
        0x1F1F1F, 0x191919, 0x141414, 0x262626, 0xECE8E2, 0xA9A39B, 0x302E2C, 0xD97757, 0x1F0E07,
      ],
      light: [
        0xF1EEE9, 0xFAF9F6, 0xFFFFFF, 0xFFFFFF, 0x1F1E1C, 0x57524C, 0xE4DFD8, 0xB85A3A, 0xFFFFFF,
      ]),
    Palette(
      name: "Tokyo Night",
      dark: [
        0x16161E, 0x1A1B26, 0x13141C, 0x232433, 0xC0CAF5, 0x9099C4, 0x292E42, 0x7AA2F7, 0x0F1530,
      ],
      light: [
        0xD6D8E1, 0xE1E2E7, 0xF3F3F6, 0xFFFFFF, 0x343B58, 0x4A5172, 0xC8CAD6, 0x2E61C9, 0xFFFFFF,
      ]),
    Palette(
      name: "Kanagawa",
      dark: [
        0x17171E, 0x1F1F28, 0x16161D, 0x2A2A37, 0xDCD7BA, 0xA6A396, 0x2E2E3C, 0xDCD7BA, 0x1F1F28,
      ],
      light: [
        0xE7DEB4, 0xF2ECBC, 0xF7F2CF, 0xFBF7DD, 0x43436C, 0x4F4C66, 0xD8CF9F, 0x4D699B, 0xFFFFFF,
      ]),
  ]
  // The theme's accent role. The app mirrors its theme into the App Group for the Share Extension.
  static func accent(_ theme: Int, dark: Bool) -> Color {
    let style = presets[presets.indices.contains(theme) ? theme : 0]
    return color((dark ? style.dark : style.light)[7])
  }
  static func color(_ v: Int) -> Color {
    Color(
      red: Double(v >> 16) / 255, green: Double((v >> 8) & 255) / 255, blue: Double(v & 255) / 255)
  }
  static let colors = ["red", "purple", "orange", "green", "magenta", "teal", "blue", "neutral"]
  static func space(_ name: String, dark: Bool) -> Color {
    let values =
      dark
      ? [0xE5534B, 0x9D7BEA, 0xE8913A, 0x3FB86B, 0xD95BA8, 0x2EB5A8, 0x5B8DEF, 0x8B8F98]
      : [0xC93A33, 0x7550D0, 0xC26A12, 0x22894A, 0xB33A84, 0x13867B, 0x2F65D2, 0x727780]
    return color(values[colors.firstIndex(of: name) ?? 7])
  }
}
