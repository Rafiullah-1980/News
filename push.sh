#!/data/data/com.termux/files/usr/bin/bash
# Usage: bash push.sh   (takes newest news-site*.zip from Downloads, unzips here, pushes to GitHub)
cd ~/news || exit 1
Z=$(ls -t ~/storage/downloads/news-site*.zip 2>/dev/null | head -1)
[ -n "$Z" ] && unzip -o "$Z" -d ~/news-tmp >/dev/null && cp -r ~/news-tmp/news/. ~/news/ && rm -rf ~/news-tmp && echo "Updated from $Z"
git add -A
git commit -m "update $(date +%F-%H%M)" || echo "Nothing new to commit"
git push -u origin main
