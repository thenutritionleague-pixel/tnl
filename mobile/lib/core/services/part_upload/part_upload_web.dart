import 'dart:async';
import 'dart:js_interop';
import 'dart:typed_data';

import 'package:web/web.dart' as web;

import 'part_upload.dart';

/// Browser builds: a plain XMLHttpRequest, for its upload progress events.
Future<PartPutResult> putPart(
  String url,
  Uint8List chunk, {
  void Function(int sent)? onSent,
  Duration stall = const Duration(seconds: 60),
}) {
  final done = Completer<PartPutResult>();
  final xhr = web.XMLHttpRequest();
  var lastMove = DateTime.now();
  Timer? watchdog;

  void finish(FutureOr<PartPutResult> Function() result) {
    watchdog?.cancel();
    if (done.isCompleted) return;
    try {
      done.complete(result());
    } catch (e) {
      done.completeError(e);
    }
  }

  xhr.open('PUT', url);
  xhr.upload.onprogress = ((web.ProgressEvent e) {
    lastMove = DateTime.now();
    onSent?.call(e.loaded);
  }).toJS;
  xhr.onload = ((web.Event _) {
    finish(() => PartPutResult(xhr.status, xhr.getResponseHeader('ETag')));
  }).toJS;
  xhr.onerror = ((web.Event _) {
    finish(() => throw Exception('network error'));
  }).toJS;
  xhr.onabort = ((web.Event _) {
    finish(() => throw PartStalledException(stall));
  }).toJS;

  // Abort only when NOTHING has moved for [stall]; slow but moving is fine.
  watchdog = Timer.periodic(const Duration(seconds: 5), (_) {
    if (DateTime.now().difference(lastMove) > stall) xhr.abort();
  });

  xhr.send(chunk.toJS);
  return done.future;
}
