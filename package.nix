{
  runCommand,
  python3,
  inter,
  ...
}:
runCommand "netview" {} ''
  mkdir -p $out/bin $out/share/netview
  cp ${./web}/* $out/share/netview/
  font=$(find ${inter}/share/fonts -iname '*variable*.ttf' ! -iname '*italic*' | head -1)
  test -n "$font"
  cp "$font" $out/share/netview/inter.ttf
  cat > $out/bin/netview-collect <<EOF
  #!${python3}/bin/python3
  EOF
  cat ${./collector.py} >> $out/bin/netview-collect
  chmod +x $out/bin/netview-collect
''
