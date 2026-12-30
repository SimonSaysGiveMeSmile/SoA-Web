# PDF.js 6.5.438

The viewer loads these files on demand from the same origin.
They come from Mozilla's `pdfjs-dist` npm package. The legacy build supports
older WebKit runtimes. The viewer renders page canvases only.

To reproduce this directory, start in an empty temporary directory and set
`DEST` to the absolute path to this folder.

```sh
archive=$(npm pack --silent pdfjs-dist@6.5.438)
test "$(openssl dgst -sha512 -binary "$archive" | openssl base64 -A)" = \
  'vg8Pw1x+AFKy4AMDvhuWl5cOYV8d698UoEANoFFhc79hqXDnZQqnOXoxw3HG907WHOg1JYOvLhP756boddFxpA==' || exit 1
tar -xf "$archive" package/legacy/build/pdf.min.mjs package/legacy/build/pdf.worker.min.mjs package/LICENSE package/wasm package/standard_fonts
mkdir -p "$DEST/wasm"
cp package/legacy/build/*.mjs package/LICENSE "$DEST/"
cp -R package/standard_fonts "$DEST/"
cp package/wasm/LICENSE*JBIG2 package/wasm/LICENSE*OPENJPEG package/wasm/LICENSE*QCMS \
  package/wasm/jbig2.wasm package/wasm/openjpeg.wasm package/wasm/qcms_bg.wasm "$DEST/wasm/"
perl -pi -e 's/[ \t]+$//' "$DEST"/*/LICENSE*
```

Keep the worker, library, font and codec licenses together. The versioned
URL in `m/pdfReader.js` must match the directory name.
