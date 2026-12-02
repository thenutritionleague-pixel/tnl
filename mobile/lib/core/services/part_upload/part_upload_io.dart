import 'dart:typed_data';

import 'package:http/http.dart' as http;

import 'part_upload.dart';

/// Native builds: no byte progress from package:http, so report the part once
/// it lands and keep a generous whole-part budget.
Future<PartPutResult> putPart(
  String url,
  Uint8List chunk, {
  void Function(int sent)? onSent,
  Duration stall = const Duration(seconds: 60),
}) async {
  final res = await http
      .put(Uri.parse(url), body: chunk)
      .timeout(const Duration(seconds: 300));
  if (res.statusCode == 200) onSent?.call(chunk.length);
  return PartPutResult(res.statusCode, res.headers['etag'] ?? res.headers['ETag']);
}
