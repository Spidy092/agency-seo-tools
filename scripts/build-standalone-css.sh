#!/usr/bin/env bash
set -euo pipefail
input=$(mktemp)
trap 'rm -f "$input"' EXIT
printf '@tailwind base;\n@tailwind utilities;\n' > "$input"
npm exec --yes --package tailwindcss@3.4.17 -- tailwindcss \
  --input "$input" --output public/css/standalone-utilities.css \
  --content 'views/{register,onboarding,404,social/*,social/partials/*}.ejs' --minify
