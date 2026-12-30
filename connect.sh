#!/bin/sh
# Помощник студии «Диспетчер Вэл» для macOS и Linux.
# Связывает студию в твоём браузере с Claude, Codex и Gemini, которые уже стоят на этом компьютере.
#
# Кладёт один файл в свою папку внутри твоей домашней, включает его автозапуск и запускает.
# Прав администратора не просит. Что помощник умеет, написано в первых строках файла helper.mjs рядом с ним
# Убрать всё: кнопка «Отключить» у этого компьютера на сайте.
set -eu
site=$1
at=$2
key=$3

stop() { echo "Не получилось: $1" >&2; exit 1; }

main() {
  case "$(uname -s)" in
    Darwin) os=darwin; dir="$HOME/Library/Application Support/VelStudio" ;;
    Linux) os=linux; dir="$HOME/.local/share/vel-studio-helper" ;;
    *) stop "эта система пока не поддерживается" ;;
  esac
  dir=${VEL_HELPER_DIR:-$dir} # пробный запуск не трогает помощника, который уже работает
  mkdir -p "$dir"

  # Подойдёт свой Node.js от 22-й версии. Нет такого - берём его с nodejs.org и сверяем отпечаток.
  node=$(command -v node || true)
  if [ -n "$node" ] && [ "$("$node" -p 'parseInt(process.versions.node)')" -lt 22 ]; then node=; fi
  if [ -z "$node" ]; then
    ver=v24.24.0
    case "$os-$(uname -m)" in
      darwin-arm64) part=darwin-arm64; sum=a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14 ;;
      darwin-x86_64) part=darwin-x64; sum=584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272 ;;
      linux-aarch64|linux-arm64) part=linux-arm64; sum=b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8 ;;
      linux-x86_64) part=linux-x64; sum=dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937 ;;
      *) stop "поставь Node.js 22 или новее и повтори команду" ;;
    esac
    node="$dir/node/$ver/node"
    if [ ! -x "$node" ]; then
      echo "Скачиваю Node.js, около 50 МБ. Подожди минуту..."
      tmp=$(mktemp -d)
      trap 'rm -rf "$tmp"' EXIT
      curl -fsSL "https://nodejs.org/dist/$ver/node-$ver-$part.tar.gz" -o "$tmp/node.tgz" || stop "Node.js не скачался, проверь интернет"
      got=$( (sha256sum "$tmp/node.tgz" 2>/dev/null || shasum -a 256 "$tmp/node.tgz") | cut -d' ' -f1)
      [ "$got" = "$sum" ] || stop "Node.js скачался с ошибкой, запусти команду ещё раз"
      tar -xzf "$tmp/node.tgz" -C "$tmp" "node-$ver-$part/bin/node"
      mkdir -p "$dir/node/$ver"
      mv "$tmp/node-$ver-$part/bin/node" "$node"
    fi
  fi
  curl -fsSL "$at/helper.mjs" -o "$dir/helper.mjs" || stop "сайт не отдал помощника"
  "$node" "$dir/helper.mjs" open "$site" "$key" </dev/null
}
main
