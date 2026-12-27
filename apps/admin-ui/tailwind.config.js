/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        tomato: {
          50: '#fff1f0',
          100: '#ffe0dc',
          400: '#ff6b57',
          500: '#ef4444',
          600: '#dc2626',
          700: '#b91c1c',
        },
        surface: {
          950: '#090b10',
          900: '#0f131b',
          850: '#141923',
          800: '#1a2130',
          700: '#263044',
        },
      },
    },
  },
  plugins: [],
};
