/** @type {import('tailwindcss').Config} */
export default {
  content: [
    "./index.html",
    "./src/**/*.{vue,js,ts,jsx,tsx}",
  ],
  theme: {
    extend: {
      colors: {
        primary: {
          50: '#EEF7FC',
          100: '#D9EEFA',
          200: '#BAE8F8',
          500: '#3B8EC9',
          600: '#2B7CB8',
          700: '#23679A',
        },
        sand: {
          bg: '#F7F5F0',
          soft: '#EFECE5',
          border: '#E5E0D5',
          ink: '#1C2422',
          muted: '#6B726E',
        },
        gold: {
          DEFAULT: '#B47B2B',
          soft: '#FDF3E1',
          text: '#9A6318',
        },
      }
    },
  },
  plugins: [],
}
