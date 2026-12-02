import 'dart:typed_data';

import 'part_upload_io.dart' if (dart.library.js_interop) 'part_upload_web.dart' as impl;

/// What one presigned part PUT came back with.
class PartPutResult {
  final int status;
  final String? etag;
  const PartPutResult(this.status, this.etag);
}

/// Thrown when a part stops making progress, so the caller retries it.
class PartStalledException implements Exception {
  final Duration after;
  const PartStalledException(this.after);
  @override
  String toString() => 'no upload progress for ${after.inSeconds}s';
}

/// PUT [chunk] to a presigned [url].
///
/// [onSent] gets the bytes of THIS part sent so far, so the progress bar moves
/// during a part instead of jumping once per 8 MB. The part fails only when
/// nothing has moved for [stall] -- a slow link that is still sending is never
/// cut off, which a fixed timeout did to members uploading at under 1 Mbps.
Future<PartPutResult> putPart(
  String url,
  Uint8List chunk, {
  void Function(int sent)? onSent,
  Duration stall = const Duration(seconds: 60),
}) =>
    impl.putPart(url, chunk, onSent: onSent, stall: stall);
