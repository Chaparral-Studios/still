# Still v1.11 — App Store "What's New"

Animated images in GitHub READMEs are now blocked. GitHub serves README
images through its own image proxy, with addresses that don't end in .gif
or .webp, and some image hosts refuse the quick check Still used to tell
what kind of file an address points to. Still then let the image play.
It now reads the first few kilobytes of the file instead, which works on
any host.
