/**
 * The portal's design tokens and component defaults (portal design refresh, proposal §2.2), as plain objects so
 * the portal and the Yoda Reporter extension build the same Vuetify theme. Light theme only for now.
 */
// `autocomplete: 'off'` (1.108.1): Vuetify gives inputs generated ids and no name, so the browser's form history matched
// unrelated fields and floated old entries (a stray "10") over dialogs. Fields that want autofill (sign-in, passwords,
// one-time codes) name their own `autocomplete`, which wins over this default.
const field = { variant: 'outlined', density: 'compact', color: 'primary', hideDetails: 'auto', autocomplete: 'off' } as const
/**
 * A counter always shows (1.121.2). Vuetify shows it only while the field has focus, so its line went away as the mouse
 * went down on the button below: the button moved up and the click was lost.
 */
const countedField = { ...field, persistentCounter: true } as const

export const vuetifyTheme = {
  defaultTheme: 'light',
  themes: {
    light: {
      dark: false,
      colors: {
        background: '#F4F6F9',
        surface: '#FFFFFF',
        'surface-bright': '#FFFFFF',
        'surface-light': '#EDF1F6',
        'surface-variant': '#1A2433', // tooltips
        'on-surface-variant': '#FFFFFF',
        'on-surface': '#1A2433',
        'on-background': '#1A2433',
        primary: '#1F5FBF',
        'primary-darken-1': '#184C99',
        'primary-soft': '#E8F0FB',
        'on-primary-soft': '#1A4F9E',
        secondary: '#0B2545', // navy: rail, strong secondary emphasis
        'secondary-darken-1': '#071A33',
        nav: '#0B2545',
        'on-nav': '#C3D0E2',
        'nav-hover': '#12305A',
        'nav-active': '#173A66',
        'nav-label': '#8BA0BF',
        'nav-accent': '#6FA8FF',
        success: '#1D6B3A',
        'success-soft': '#E5F3EA',
        'success-dot': '#2F8A4F',
        warning: '#7A4F00',
        'warning-soft': '#FCF0D7',
        'warning-dot': '#B07800',
        error: '#B3261E',
        'error-soft': '#FBE8E6',
        'error-dot': '#D0342C',
        info: '#1A4F9E',
        'info-soft': '#E8F0FB',
        'info-dot': '#2F6FD0',
        neutral: '#465264',
        'neutral-soft': '#EDF1F6',
        'neutral-dot': '#7A8699',
        ai: '#4A3FA0',
        'ai-soft': '#EFEDFB',
        'ai-dot': '#6A5CD6',
        'border-strong': '#8A95A5',
      },
      variables: {
        'border-color': '#0B2545',
        'border-opacity': 0.15,
        'high-emphasis-opacity': 1,
        'medium-emphasis-opacity': 0.72,
        'disabled-opacity': 0.45,
        'hover-opacity': 0.04,
        'focus-opacity': 0.12,
        'selected-opacity': 0.08,
        'activated-opacity': 0.12,
        'pressed-opacity': 0.12,
        'theme-kbd': '#EDF1F6',
        'theme-on-kbd': '#1A2433',
        'theme-code': '#EDF1F6',
        'theme-on-code': '#1A2433',
      },
    },
  },
}

export const vuetifyDefaults = {
  VAppBar: { flat: true, border: 'b', height: 56, color: 'surface' },
  VNavigationDrawer: { color: 'nav', width: 248, border: 0 },
  VBtn: { variant: 'flat', rounded: 'md', class: 'text-none' },
  VTab: { class: 'text-none' },
  VTabs: { color: 'primary', density: 'compact' },
  VCard: { variant: 'flat', border: true, rounded: 'lg' },
  VChip: { size: 'small', variant: 'tonal', rounded: 'pill' },
  VTextField: countedField,
  VTextarea: { ...countedField, autoGrow: true, rows: 3 },
  VSelect: field,
  VAutocomplete: field,
  VCombobox: countedField,
  // 1.113.5: file inputs had no default, so they fell back to Vuetify's filled, 56px field beside outlined 40px ones.
  VFileInput: field,
  VCheckbox: { density: 'compact', color: 'primary', hideDetails: 'auto' },
  VSwitch: { density: 'compact', color: 'primary', inset: true, hideDetails: 'auto' },
  VTable: { density: 'comfortable', hover: true },
  VDataTable: { density: 'comfortable', hover: true, itemsPerPage: 25 },
  VList: { density: 'compact' },
  VDialog: { maxWidth: 560, scrollable: true },
  VAlert: { variant: 'tonal', density: 'compact', border: 'start' },
  VProgressLinear: { color: 'primary', rounded: true, height: 6 },
  VTooltip: { location: 'top', openDelay: 400 },
  VMenu: { offset: 4 },
}
