import 'dart:async';
import 'package:flutter/material.dart';
import 'package:go_router/go_router.dart';
import 'package:google_fonts/google_fonts.dart';
import 'package:supabase_flutter/supabase_flutter.dart';
import 'package:image_picker/image_picker.dart';
import '../../../core/constants/app_colors.dart';
import '../../../core/services/task_service.dart';
import '../../../core/models/submission_state.dart';
import '../../../core/services/profile_service.dart';
import '../../../core/utils/session_mixin.dart';
import '../../../core/utils/org_date_utils.dart';
import '../../../core/theme/theme_colors.dart';
import '../../../core/logic/member_view.dart';

class TasksScreen extends StatefulWidget {
  const TasksScreen({super.key});
  @override
  State<TasksScreen> createState() => _TasksScreenState();
}

class _TasksScreenState extends State<TasksScreen>
    with SessionAwareMixin {
  bool _loading = true;
  bool _loadError = false;
  List<Map<String, dynamic>> _tasks = [];
  List<Map<String, dynamic>> _submissions = [];
  // Teammates' submissions, used only for team-scoped tasks.
  List<Map<String, dynamic>> _teamSubmissions = [];
  String? _profileId;
  String? _orgId;
  String _orgTimezone = 'UTC';
  /// 'week' for city events (a new task each week), 'day' for National (a new
  /// task each day). Only affects wording — grouping is by week_number either way.
  String _periodLabel = 'week';
  int? _selectedWeek; // null = show all
  Timer? _timer;
  Timer? _pendingRefreshTimer;
  Duration _untilMidnight = Duration.zero;

  @override
  void initState() {
    super.initState();
    waitForSession(then: _load);
    _startCountdown();
  }

  @override
  void dispose() {
    _timer?.cancel();
    _pendingRefreshTimer?.cancel();
    super.dispose();
  }

  /// 'Week' or 'Day', capitalised for display.
  String _periodWord() => _periodLabel == 'day' ? 'Day' : 'Week';

  void _startCountdown() {
    _updateCountdown();
    _timer = Timer.periodic(const Duration(seconds: 60), (_) => _updateCountdown());
  }

  void _updateCountdown() {
    if (mounted) setState(() => _untilMidnight = untilOrgMidnight(_orgTimezone));
  }

  /// Silently re-fetch only submissions (no loading spinner) to pick up
  /// AI approval/rejection that happened after the initial load.
  Future<void> _refreshSubmissions() async {
    final authId = Supabase.instance.client.auth.currentUser?.id;
    if (authId == null || _profileId == null || _orgId == null) return;
    try {
      final subs = await TaskService.getUserSubmissions(_profileId!, _orgId!);
      if (mounted) setState(() => _submissions = subs);
      _schedulePendingRefresh();
    } catch (_) {}
  }

  /// Keep polling every 30 s while a today-submission is still being CHECKED.
  ///
  /// Deliberately not "pending": a submission the AI handed to a human keeps
  /// status='pending' until an admin acts, which can be hours. Re-arming a 30 s
  /// timer for that across ~1,000 members is constant needless load for a state
  /// that will not change on its own.
  void _schedulePendingRefresh() {
    _pendingRefreshTimer?.cancel();
    final todayStr = orgEffectiveTodayStr(_orgTimezone);
    final hasChecking = _submissions.any((s) =>
        (s['submitted_date'] as String?) == todayStr &&
        submissionStateFrom(s['status'] as String?, s['ai_status'] as String?)
            .worthPolling);
    if (!hasChecking) return;
    _pendingRefreshTimer = Timer(const Duration(seconds: 30), _refreshSubmissions);
  }

  Future<void> _load() async {
    if (mounted) setState(() { _loading = true; _loadError = false; });
    final authId = Supabase.instance.client.auth.currentUser?.id;
    if (authId == null) {
      if (mounted) setState(() => _loading = false);
      return;
    }
    try {
      final profile = await ProfileService.getProfile(authId);
      if (profile == null) { if (mounted) setState(() => _loading = false); return; }

      final teamMembership = await ProfileService.getTeamMembership(profile['id'], profile['org_id']);
      dynamic firstIfList(dynamic v) => (v is List) ? (v.isNotEmpty ? v.first : null) : v;
      final team = firstIfList(teamMembership?['teams']);
      final teamId = team?['id'] as String?;
      final org = firstIfList(profile['organizations']);
      final orgTz = (org?['timezone'] as String?) ?? 'UTC';

      final tasks = await TaskService.getActiveTasks(profile['org_id'], teamId);
      final subs = await TaskService.getUserSubmissions(profile['id'], profile['org_id']);
      final periodLabel = await TaskService.getPeriodLabel(profile['org_id']);
      // Only needed when the challenge actually has a team-scoped task, so the
      // ordinary day costs no extra query.
      final hasTeamTask = tasks.any((t) => t['submission_scope'] == 'team');
      final teamSubs = (hasTeamTask && teamId != null)
          ? await TaskService.getTeamSubmissions(teamId, profile['org_id'])
          : <Map<String, dynamic>>[];

      if (mounted) {
        setState(() {
          _profileId = profile['id'];
          _orgId = profile['org_id'];
          _orgTimezone = orgTz;
          _periodLabel = periodLabel;
          _tasks = tasks;
          _submissions = subs;
          _teamSubmissions = teamSubs;
          _loading = false;
          _loadError = false;
        });
        _updateCountdown();
        _schedulePendingRefresh();
      }
    } catch (e) {
      debugPrint('TASKS_LOAD_ERROR: $e');
      if (handleLoadError(e)) return;
      if (mounted) setState(() { _loading = false; _loadError = true; });
    }
  }

  /// Returns today's submission status for a specific task.
  /// Uses the grace-aware effective date so a 00:00–00:14 submission
  /// (stored as yesterday by the DB trigger) is correctly matched.
  /// Whether a TEAM-scoped task has already been done by this team -- on ANY
  /// day, not just today. Returns the name to show, or 'You' when it was this
  /// member's own earlier entry.
  ///
  /// The date filter that used to be here matched the old database rule of one
  /// team entry per team per DAY. A team task is now completed once for the
  /// whole task, however many days it stays open, so a teammate's entry from
  /// yesterday still means this member must not submit. Without this the card
  /// showed "Submit" the next morning, the member picked a photo, uploaded it,
  /// and the database threw it out -- a wasted upload and a confusing error.
  String? _teamEntryFor(String taskId) {
    for (final s in _teamSubmissions) {
      if (s['task_id'] != taskId) continue;
      if (s['user_id'] == _profileId) return 'You';
      final prof = s['profiles'];
      final name = prof is Map ? prof['name'] as String? : null;
      return (name == null || name.trim().isEmpty) ? 'A teammate' : name.trim();
    }
    return null;
  }

  /// Past days the member can still fix: a rejected submission with nothing
  /// successful for that same task and day, still inside its resubmit window.
  ///
  /// The window is the same rule History applies (resubmitWindowOpen). Without
  /// it the banner promised "you can still earn these" for days History had
  /// already closed, so a member tapped through to cards that said "This day
  /// is now closed" -- for a week, on rejections an admin had long since
  /// settled with manual points.
  ///
  /// Today is excluded because the task card already shows "Resubmit" for it.
  /// Members kept missing the small History chip in the header, so 57 members
  /// were sitting on 61 recoverable submissions without knowing -- points they
  /// had already done the work for.
  int get _fixableCount {
    final todayStr = orgEffectiveTodayStr(_orgTimezone);
    final byDay = <String, List<Map<String, dynamic>>>{};
    for (final s in _submissions) {
      final d = s['submitted_date'] as String?;
      if (d == null || d == todayStr) continue;
      byDay.putIfAbsent('${s['task_id']}|$d', () => []).add(s);
    }
    var n = 0;
    for (final rows in byDay.values) {
      final settled = rows.any((r) => r['status'] != 'rejected');
      if (settled) continue;
      final now = DateTime.now();
      final open = rows.any((r) {
        if (r['status'] != 'rejected') return false;
        final raw = r['reviewed_at'] as String?;
        return resubmitWindowOpen(raw == null ? null : DateTime.tryParse(raw)?.toLocal(), now);
      });
      if (open) n++;
    }
    return n;
  }

  /// The member's own still-undecided submission for this task today, if any.
  /// Needed to offer "Replace photo" -- the server will only swap a pending row.
  String? _pendingSubmissionId(String taskId) {
    final todayStr = orgEffectiveTodayStr(_orgTimezone);
    for (final s in _submissions) {
      if (s['task_id'] != taskId) continue;
      if ((s['submitted_date'] as String?) != todayStr) continue;
      if (s['status'] != 'pending') continue;
      return s['id'] as String?;
    }
    return null;
  }

  SubmissionState _submissionState(String taskId, {bool isTeamTask = false}) {
    final todayStr = orgEffectiveTodayStr(_orgTimezone);
    final todayMatch = _submissions.where(
      (s) => s['task_id'] == taskId && (s['submitted_date'] as String?) == todayStr,
    ).toList();
    if (todayMatch.isEmpty) {
      // Nothing of their own. For a team task a teammate may already have done
      // it, in which case this member must not be able to try -- the database
      // would reject it and they would have wasted the upload.
      if (isTeamTask && _teamEntryFor(taskId) != null) {
        return SubmissionState.doneByTeammate;
      }
      return SubmissionState.notSubmitted;
    }
    // Sort by submitted_at descending to get the latest one (handles multiple today)
    todayMatch.sort((a, b) =>
        (b['submitted_at'] as String? ?? '').compareTo(a['submitted_at'] as String? ?? ''));
    return submissionStateFrom(
      todayMatch.first['status'] as String?,
      todayMatch.first['ai_status'] as String?,
    );
  }

  /// Returns the rejection reason only if TODAY's submission is rejected.
  String? _rejectionReason(String taskId) {
    final todayStr = orgEffectiveTodayStr(_orgTimezone);
    final todayMatch = _submissions.where(
      (s) => s['task_id'] == taskId && (s['submitted_date'] as String?) == todayStr,
    ).toList();
    if (todayMatch.isEmpty) return null;
    todayMatch.sort((a, b) =>
        (b['submitted_at'] as String? ?? '').compareTo(a['submitted_at'] as String? ?? ''));
    final first = todayMatch.first;
    if ((first['status'] as String?) == 'rejected') {
      return first['rejection_reason'] as String?;
    }
    return null;
  }

  // Returns grouped tasks by week, optionally filtered
  Map<int, List<Map<String, dynamic>>> get _grouped {
    final Map<int, List<Map<String, dynamic>>> result = {};
    for (final t in _tasks) {
      final w = t['week_number'] as int? ?? 1;
      if (_selectedWeek != null && w != _selectedWeek) continue;
      result.putIfAbsent(w, () => []).add(t);
    }
    return result;
  }

  List<int> get _weeks {
    final ws = _tasks.map((t) => t['week_number'] as int? ?? 1).toSet().toList()..sort();
    return ws;
  }

  int get _todayCount => _tasks.length;

  String _countdownLabel() {
    final h = _untilMidnight.inHours;
    final m = _untilMidnight.inMinutes % 60;
    return '${h}h ${m}m until midnight';
  }

  @override
  Widget build(BuildContext context) {
    if (_loading) return const _TaskSkeleton();

    final weeks = _weeks;
    final grouped = _grouped;
    final sortedWeeks = grouped.keys.toList()..sort();

    return Scaffold(
      body: RefreshIndicator(
        onRefresh: _load,
        color: AppColors.primary,
        child: CustomScrollView(
          physics: const AlwaysScrollableScrollPhysics(),
          slivers: [
            // ── Header ─────────────────────────────────────────────
            SliverToBoxAdapter(
              child: Container(
                color: Theme.of(context).colorScheme.surface,
                padding: EdgeInsets.only(
                  top: MediaQuery.of(context).padding.top + 16,
                  left: 18, right: 18, bottom: 0,
                ),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      children: [
                        Expanded(
                          child: Text(
                            "Today's Tasks",
                            style: GoogleFonts.instrumentSerif(fontSize: 36, color: context.textPrimary),
                          ),
                        ),
                        GestureDetector(
                          onTap: () => context.push('/tasks/history'),
                          child: Container(
                            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 7),
                            decoration: BoxDecoration(
                              // Turns red while something is fixable, so the chip
                              // reads as an alert rather than a quiet link.
                              color: (_fixableCount > 0 ? AppColors.rejected : AppColors.primary)
                                  .withValues(alpha: 0.1),
                              borderRadius: BorderRadius.circular(20),
                            ),
                            child: Row(
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                Icon(Icons.history_rounded, size: 14,
                                    color: _fixableCount > 0 ? AppColors.rejected : AppColors.primary),
                                const SizedBox(width: 4),
                                Text(
                                  'History',
                                  style: TextStyle(
                                    fontSize: 12,
                                    fontWeight: FontWeight.w700,
                                    color: _fixableCount > 0 ? AppColors.rejected : AppColors.primary,
                                  ),
                                ),
                                if (_fixableCount > 0) ...[
                                  const SizedBox(width: 5),
                                  Container(
                                    padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1),
                                    decoration: const BoxDecoration(
                                      color: AppColors.rejected,
                                      shape: BoxShape.circle,
                                    ),
                                    child: Text(
                                      '$_fixableCount',
                                      style: const TextStyle(
                                        fontSize: 11,
                                        fontWeight: FontWeight.w800,
                                        color: Colors.white,
                                      ),
                                    ),
                                  ),
                                ],
                              ],
                            ),
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 14),

                    // Countdown banner
                    Container(
                      padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 12),
                      decoration: BoxDecoration(
                        color: const Color(0xFF1E293B),
                        borderRadius: BorderRadius.circular(12),
                      ),
                      child: Row(
                        children: [
                          const Icon(Icons.access_time, color: Colors.white60, size: 16),
                          const SizedBox(width: 8),
                          const Text('Daily deadline', style: TextStyle(color: Colors.white60, fontSize: 13)),
                          const Spacer(),
                          Text(
                            _countdownLabel(),
                            style: const TextStyle(color: Colors.white, fontWeight: FontWeight.w700, fontSize: 13),
                          ),
                        ],
                      ),
                    ),

                    // Sits between the deadline and the task list, where the eye
                    // already goes, because the History chip in the header was
                    // being missed. Stays until every past day is settled.
                    if (_fixableCount > 0) ...[
                      const SizedBox(height: 10),
                      GestureDetector(
                        onTap: () => context.push('/tasks/history'),
                        child: Container(
                          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
                          decoration: BoxDecoration(
                            color: AppColors.rejected.withValues(alpha: 0.12),
                            borderRadius: BorderRadius.circular(12),
                            border: Border.all(color: AppColors.rejected.withValues(alpha: 0.45)),
                          ),
                          child: Row(
                            children: [
                              const Icon(Icons.refresh_rounded, color: AppColors.rejected, size: 18),
                              const SizedBox(width: 10),
                              Expanded(
                                child: Column(
                                  crossAxisAlignment: CrossAxisAlignment.start,
                                  children: [
                                    Text(
                                      _fixableCount == 1
                                          ? '1 task needs a new photo'
                                          : '$_fixableCount tasks need a new photo',
                                      style: const TextStyle(
                                        color: AppColors.rejected,
                                        fontWeight: FontWeight.w700,
                                        fontSize: 13.5,
                                      ),
                                    ),
                                    const SizedBox(height: 2),
                                    Text(
                                      'You can still earn these Broccolis \u2014 tap to fix',
                                      style: TextStyle(
                                        color: context.textSecondary,
                                        fontSize: 12,
                                      ),
                                    ),
                                  ],
                                ),
                              ),
                              const Icon(Icons.chevron_right_rounded, color: AppColors.rejected, size: 20),
                            ],
                          ),
                        ),
                      ),
                    ],
                    const SizedBox(height: 14),

                    // Week filter tabs
                    SingleChildScrollView(
                      scrollDirection: Axis.horizontal,
                      child: Row(
                        children: [
                          _WeekTab(
                            label: 'All (${_tasks.length})',
                            selected: _selectedWeek == null,
                            onTap: () => setState(() => _selectedWeek = null),
                          ),
                          ...weeks.map((w) => _WeekTab(
                            label: '${_periodWord()} $w',
                            selected: _selectedWeek == w,
                            onTap: () => setState(() => _selectedWeek = w),
                          )),
                        ],
                      ),
                    ),
                    const SizedBox(height: 6),
                  ],
                ),
              ),
            ),

            // ── Task list ────────────────────────────────────────────
            if (_loadError)
              SliverFillRemaining(
                child: Center(
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      const Text('😕', style: TextStyle(fontSize: 48)),
                      const SizedBox(height: 12),
                      Text('Could not load tasks.',
                          style: TextStyle(color: context.textSecondary, fontSize: 16)),
                      const SizedBox(height: 16),
                      TextButton(
                        onPressed: _load,
                        child: const Text('Tap to retry'),
                      ),
                    ],
                  ),
                ),
              )
            else if (_tasks.isEmpty)
              SliverFillRemaining(
                child: Center(
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Text('🎉', style: TextStyle(fontSize: 48)),
                      SizedBox(height: 12),
                      Text('No active tasks right now.',
                          style: TextStyle(color: context.textSecondary, fontSize: 16)),
                    ],
                  ),
                ),
              )
            else
              SliverPadding(
                padding: const EdgeInsets.fromLTRB(0, 8, 0, 32),
                sliver: SliverList(
                  delegate: SliverChildListDelegate([
                    ...sortedWeeks.map((week) {
                      final weekTasks = grouped[week]!;
                      final completedCount = weekTasks.where((t) => _submissionState(t['id'], isTeamTask: t['submission_scope'] == 'team').countsAsDone).length;
                      return Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          _WeekHeader(
                            week: week,
                            periodWord: _periodWord(),
                            taskCount: weekTasks.length,
                            completedCount: completedCount,
                          ),
                          ...weekTasks.map((task) {
                            final status = _submissionState(task['id'], isTeamTask: task['submission_scope'] == 'team');
                            final teammate = task['submission_scope'] == 'team' ? _teamEntryFor(task['id']) : null;
                            final rejectionReason = _rejectionReason(task['id']);
                            return _TaskCard(
                              task: task,
                              status: status,
                              teammateName: teammate,
                              rejectionReason: rejectionReason,
                              pendingSubmissionId: _pendingSubmissionId(task['id']),
                              profileId: _profileId ?? '',
                              orgId: _orgId ?? '',
                              orgTimezone: _orgTimezone,
                              onDone: _load,
                            );
                          }),
                        ],
                      );
                    }),
                  ]),
                ),
              ),
          ],
        ),
      ),
    );
  }
}

// ── Week section header ──────────────────────────────────────────────────────

class _WeekHeader extends StatelessWidget {
  final int week;
  /// 'Week' or 'Day' — city events add a task each week, National each day.
  final String periodWord;
  final int taskCount;
  final int completedCount;
  const _WeekHeader({
    required this.week,
    required this.periodWord,
    required this.taskCount,
    required this.completedCount,
  });

  @override
  Widget build(BuildContext context) {
    final allDone = completedCount == taskCount && taskCount > 0;
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 20, 16, 8),
      child: Row(
        children: [
          Container(
            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
            decoration: BoxDecoration(
              color: AppColors.primary.withValues(alpha: 0.1),
              borderRadius: BorderRadius.circular(8),
            ),
            child: Text(
              'Since $periodWord $week',
              style: const TextStyle(
                fontSize: 12,
                fontWeight: FontWeight.w700,
                color: AppColors.primary,
                letterSpacing: 0.3,
              ),
            ),
          ),
          const SizedBox(width: 10),
          Expanded(child: Container(height: 1, color: Theme.of(context).colorScheme.outline.withValues(alpha: 0.4))),
          const SizedBox(width: 10),
          Text(
            allDone ? '✓ All done' : '$completedCount / $taskCount done',
            style: TextStyle(
              fontSize: 11,
              fontWeight: FontWeight.w600,
              color: allDone ? AppColors.success : context.textHint,
            ),
          ),
        ],
      ),
    );
  }
}

// ── Week filter tab ─────────────────────────────────────────────────────────

class _WeekTab extends StatelessWidget {
  final String label;
  final bool selected;
  final VoidCallback onTap;
  const _WeekTab({required this.label, required this.selected, required this.onTap});

  @override
  Widget build(BuildContext context) => GestureDetector(
        onTap: onTap,
        child: Container(
          margin: const EdgeInsets.only(right: 8, bottom: 10),
          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 8),
          decoration: BoxDecoration(
            color: selected ? AppColors.primary : Theme.of(context).colorScheme.surface,
            borderRadius: BorderRadius.circular(20),
            border: Border.all(color: selected ? AppColors.primary : Theme.of(context).colorScheme.outline),
          ),
          child: Text(
            label,
            style: TextStyle(
              fontSize: 13,
              fontWeight: FontWeight.w600,
              color: selected ? Colors.white : Theme.of(context).colorScheme.onSurface.withValues(alpha: 0.65),
            ),
          ),
        ),
      );
}

// ── Task card ───────────────────────────────────────────────────────────────

class _TaskCard extends StatelessWidget {
  final Map<String, dynamic> task;
  final SubmissionState status;
  final String? teammateName;
  final String? rejectionReason;
  final String? pendingSubmissionId;
  final String profileId;
  final String orgId;
  final String orgTimezone;
  final VoidCallback onDone;

  const _TaskCard({
    required this.task,
    required this.status,
    this.teammateName,
    this.rejectionReason,
    this.pendingSubmissionId,
    required this.profileId,
    required this.orgId,
    required this.orgTimezone,
    required this.onDone,
  });

  Color get _statusColor => status.color;

  /// Swap the photo on a submission the AI has not decided yet.
  ///
  /// The upload happens before anything is changed, so a failed pick or a dropped
  /// connection leaves the original submission exactly as it was. Every rule --
  /// own row, still pending, today only, twice at most -- is enforced by the
  /// server, and its message is what the member sees when one is hit.
  Future<void> _replacePhoto(BuildContext context) async {
    final id = pendingSubmissionId;
    if (id == null) return;

    final picked = await showModalBottomSheet<XFile?>(
      context: context,
      backgroundColor: AppColors.surface,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(20)),
      ),
      builder: (sheetCtx) => SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            const Padding(
              padding: EdgeInsets.fromLTRB(20, 18, 20, 4),
              child: Text('Replace your photo',
                  style: TextStyle(fontSize: 15, fontWeight: FontWeight.w700)),
            ),
            const Padding(
              padding: EdgeInsets.fromLTRB(20, 0, 20, 12),
              child: Text(
                'Your new photo replaces the one you sent. Nothing is lost if you cancel.',
                style: TextStyle(fontSize: 12, color: AppColors.textSecondary, height: 1.4),
              ),
            ),
            ListTile(
              leading: const Icon(Icons.camera_alt_outlined),
              title: const Text('Take a photo'),
              onTap: () async => Navigator.pop(sheetCtx,
                  await ImagePicker().pickImage(source: ImageSource.camera, imageQuality: 85)),
            ),
            ListTile(
              leading: const Icon(Icons.photo_library_outlined),
              title: const Text('Choose from gallery'),
              onTap: () async => Navigator.pop(sheetCtx,
                  await ImagePicker().pickImage(source: ImageSource.gallery, imageQuality: 85)),
            ),
            const SizedBox(height: 6),
          ],
        ),
      ),
    );
    if (picked == null || !context.mounted) return;

    final messenger = ScaffoldMessenger.of(context);
    showDialog(
      context: context,
      barrierDismissible: false,
      builder: (_) => const Center(child: CircularProgressIndicator()),
    );

    try {
      await TaskService.replaceSubmissionImage(
        submissionId: id,
        taskId: task['id'] as String,
        userId: profileId,
        imageFile: picked,
      );
      if (context.mounted) Navigator.of(context, rootNavigator: true).pop();
      messenger.showSnackBar(const SnackBar(
        content: Text('Photo replaced — we\u2019re checking the new one.',
            style: TextStyle(color: AppColors.surface, fontWeight: FontWeight.w600)),
        backgroundColor: AppColors.success,
        behavior: SnackBarBehavior.floating,
      ));
      onDone();
    } catch (e) {
      if (context.mounted) Navigator.of(context, rootNavigator: true).pop();
      // The server's own wording is the clearest thing to show: "already
      // reviewed", "only today's", "replaced twice today".
      final msg = e is PostgrestException
          ? e.message
          : e is UnsupportedImageFormatException
              ? e.toString()
              : 'Could not replace the photo. Please check your connection and try again.';
      messenger.showSnackBar(SnackBar(
        content: Text(msg,
            style: const TextStyle(color: AppColors.surface, fontWeight: FontWeight.w600)),
        backgroundColor: AppColors.rejected,
        behavior: SnackBarBehavior.floating,
        duration: const Duration(seconds: 5),
      ));
    }
  }

  void _openSubmit(BuildContext context) async {
    if (isInSubmissionLockout(orgTimezone)) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(
          content: Text('🕐  Task submission opens at 4:00 AM. Try again then!',
              style: TextStyle(color: AppColors.surface, fontWeight: FontWeight.w600)),
          backgroundColor: AppColors.secondary,
          behavior: SnackBarBehavior.floating,
          duration: Duration(seconds: 4),
        ),
      );
      return;
    }
    await context.push('/tasks/submit', extra: {
      'task': task,
      'profileId': profileId,
      'orgId': orgId,
      'orgTimezone': orgTimezone,
      'isResubmit': status == SubmissionState.rejected,
    });
    onDone();
  }

  String _fmtDate(String ymd) {
    try {
      final d = DateTime.parse(ymd);
      const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
      return '${d.day} ${months[d.month - 1]}';
    } catch (_) {
      return ymd;
    }
  }

  @override
  Widget build(BuildContext context) {
    final title  = task['title']       as String? ?? '';
    final desc   = task['description'] as String? ?? '';
    final icon   = task['icon']        as String? ?? '📋';
    final canSubmit = status.canSubmit;
    final tiers = task['points_tiers'];
    final tiersList = tiers != null ? List<Map<String, dynamic>>.from(tiers as List) : null;
    final String pointsLabel = (tiersList != null && tiersList.isNotEmpty)
        ? '${tiersList.first['points']}–${tiersList.last['points']}'
        : '${task['points'] as int? ?? 0}';
    final effectiveDateLabel = _fmtDate(orgEffectiveTodayStr(orgTimezone));

    return GestureDetector(
      onTap: canSubmit ? () => _openSubmit(context) : null,
      child: Container(
      margin: const EdgeInsets.fromLTRB(16, 0, 16, 8),
      decoration: BoxDecoration(
        color: Theme.of(context).colorScheme.surface,
        borderRadius: BorderRadius.circular(14),
        border: Border.all(
          color: status == SubmissionState.rejected ? AppColors.rejected.withValues(alpha: 0.4) : Theme.of(context).colorScheme.outline,
          width: status == SubmissionState.rejected ? 1.5 : 1,
        ),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Padding(
            padding: const EdgeInsets.all(16),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.center,
              children: [
                // Icon
                Container(
                  width: 44,
                  height: 44,
                  decoration: BoxDecoration(
                    color: Theme.of(context).colorScheme.outline.withValues(alpha: 0.15),
                    borderRadius: BorderRadius.circular(10),
                  ),
                  child: Center(child: Text(icon, style: const TextStyle(fontSize: 22))),
                ),
                const SizedBox(width: 12),

                // Title + desc
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        title,
                        style: TextStyle(
                          fontSize: 14,
                          fontWeight: FontWeight.w700,
                          color: context.textPrimary,
                          height: 1.3,
                        ),
                      ),
                      if (desc.isNotEmpty) ...[
                        const SizedBox(height: 3),
                        Text(
                          desc,
                          style: TextStyle(
                            fontSize: 12,
                            color: context.textHint,
                            height: 1.4,
                          ),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                      ],
                      const SizedBox(height: 6),
                      // Points + date
                      Row(
                        children: [
                          const Text('🥦', style: TextStyle(fontSize: 11)),
                          const SizedBox(width: 3),
                          Text(
                            pointsLabel,
                            style: const TextStyle(
                              fontSize: 11,
                              fontWeight: FontWeight.w600,
                              color: AppColors.primary,
                            ),
                          ),
                          const Spacer(),
                          Icon(Icons.calendar_today_rounded,
                              size: 10,
                              color: context.textHint),
                          const SizedBox(width: 3),
                          Text(
                            effectiveDateLabel,
                            style: TextStyle(
                              fontSize: 11,
                              fontWeight: FontWeight.w500,
                              color: context.textHint,
                            ),
                          ),
                        ],
                      ),
                    ],
                  ),
                ),
                const SizedBox(width: 12),

                // Action / status
                if (status == SubmissionState.approved ||
                    status == SubmissionState.checking ||
                    status == SubmissionState.inReview ||
                    status == SubmissionState.doneByTeammate)
                  Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Icon(status.icon, color: status.color, size: 16),
                      const SizedBox(width: 4),
                      Text(
                        status.label,
                        style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: status.color),
                      ),
                    ],
                  )
                else if (canSubmit)
                  Container(
                      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 8),
                      decoration: BoxDecoration(
                        color: _statusColor,
                        borderRadius: BorderRadius.circular(8),
                      ),
                      child: Text(
                        status.label,
                        style: const TextStyle(
                          color: Colors.white,
                          fontSize: 12,
                          fontWeight: FontWeight.w700,
                        ),
                      ),
                    ),
              ],
            ),
          ),

          // ── Rejection reason banner ──────────────────────────────────────
          if (status == SubmissionState.doneByTeammate) ...[
            Container(
              width: double.infinity,
              padding: const EdgeInsets.fromLTRB(14, 10, 14, 12),
              decoration: BoxDecoration(
                color: AppColors.success.withValues(alpha: 0.07),
                border: Border(
                  top: BorderSide(color: AppColors.success.withValues(alpha: 0.2), width: 1),
                ),
              ),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  const Icon(Icons.groups_rounded, size: 14, color: AppColors.success),
                  const SizedBox(width: 6),
                  Expanded(
                    child: Text(
                      teammateName != null
                          ? '$teammateName submitted this for your team \u2014 it only needs one entry per team.'
                          : status.detail,
                      style: const TextStyle(fontSize: 11.5, color: AppColors.success, height: 1.45),
                    ),
                  ),
                ],
              ),
            ),
          ],

          // The whole point of the In Review state: without a sentence here the
          // member just sees an amber chip and assumes the app is stuck.
          //
          // Checking shares this banner so the "Replace it" link is there in the
          // moment it is actually needed -- the seconds right after sending, when
          // the member realises they picked the wrong photo. Each state supplies
          // its own wording through status.detail and status.icon.
          if (status == SubmissionState.inReview ||
              status == SubmissionState.checking) ...[
            Container(
              width: double.infinity,
              padding: const EdgeInsets.fromLTRB(14, 10, 14, 12),
              decoration: BoxDecoration(
                color: AppColors.pending.withValues(alpha: 0.07),
                border: Border(
                  top: BorderSide(
                    color: AppColors.pending.withValues(alpha: 0.2),
                    width: 1,
                  ),
                ),
              ),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Icon(status.icon, size: 14, color: AppColors.pending),
                  const SizedBox(width: 6),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          status.detail,
                          style: const TextStyle(
                            fontSize: 11.5,
                            color: AppColors.pending,
                            height: 1.45,
                          ),
                        ),
                        // Wrong photo? Fix it here rather than waiting for a
                        // rejection or messaging an admin. Only offered while the
                        // submission is genuinely still undecided.
                        if (pendingSubmissionId != null &&
                            task['proof_type'] != 'video') ...[
                          const SizedBox(height: 6),
                          GestureDetector(
                            onTap: () => _replacePhoto(context),
                            child: const Row(
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                Icon(Icons.swap_horiz_rounded,
                                    size: 14, color: AppColors.primary),
                                SizedBox(width: 4),
                                Text(
                                  'Sent the wrong photo? Replace it',
                                  style: TextStyle(
                                    fontSize: 11.5,
                                    fontWeight: FontWeight.w700,
                                    color: AppColors.primary,
                                    decoration: TextDecoration.underline,
                                  ),
                                ),
                              ],
                            ),
                          ),
                        ],
                      ],
                    ),
                  ),
                ],
              ),
            ),
          ],

          if (status == SubmissionState.rejected) ...[
            Container(
              width: double.infinity,
              padding: const EdgeInsets.fromLTRB(14, 10, 14, 12),
              decoration: BoxDecoration(
                color: AppColors.rejected.withValues(alpha: 0.07),
                border: Border(
                  top: BorderSide(
                    color: AppColors.rejected.withValues(alpha: 0.2),
                    width: 1,
                  ),
                ),
              ),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  const Icon(Icons.info_outline_rounded,
                      size: 14, color: AppColors.rejected),
                  const SizedBox(width: 6),
                  Expanded(
                    child: Text(
                      rejectionReason != null && rejectionReason!.isNotEmpty
                          ? 'Rejected: $rejectionReason'
                          : 'Your submission was rejected. Please resubmit with a valid proof photo.',
                      style: TextStyle(
                        fontSize: 11.5,
                        color: AppColors.rejected,
                        height: 1.45,
                      ),
                    ),
                  ),
                ],
              ),
            ),
          ],
        ],
      ),
    ));
  }
}

// ── Skeleton loader ─────────────────────────────────────────────────────────

class _TaskSkeleton extends StatefulWidget {
  const _TaskSkeleton();
  @override
  State<_TaskSkeleton> createState() => _TaskSkeletonState();
}

class _TaskSkeletonState extends State<_TaskSkeleton> with SingleTickerProviderStateMixin {
  late AnimationController _ctrl;
  late Animation<double> _anim;
  @override
  void initState() {
    super.initState();
    _ctrl = AnimationController(vsync: this, duration: const Duration(milliseconds: 1000))..repeat(reverse: true);
    _anim = Tween<double>(begin: 0.3, end: 0.9).animate(_ctrl);
  }
  @override
  void dispose() { _ctrl.dispose(); super.dispose(); }

  Widget _box({double h = 14, double? w, double r = 8}) => AnimatedBuilder(
    animation: _anim,
    builder: (_, __) => Container(
      height: h, width: w,
      decoration: BoxDecoration(
        color: Colors.grey.withValues(alpha: _anim.value * 0.22),
        borderRadius: BorderRadius.circular(r),
      ),
    ),
  );

  @override
  Widget build(BuildContext context) => Scaffold(
    body: SafeArea(
      child: SingleChildScrollView(
        physics: const NeverScrollableScrollPhysics(),
        child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Container(
            color: Theme.of(context).colorScheme.surface,
            padding: const EdgeInsets.all(18),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                _box(h: 22, w: 160),
                const SizedBox(height: 8),
                _box(h: 12, w: 200),
                const SizedBox(height: 14),
                _box(h: 56, r: 12),
                const SizedBox(height: 10),
                _box(h: 44, r: 12),
                const SizedBox(height: 12),
                Row(children: [_box(h: 34, w: 80, r: 20), const SizedBox(width: 8), _box(h: 34, w: 100, r: 20)]),
              ],
            ),
          ),
          const SizedBox(height: 8),
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 18),
            child: _box(h: 11, w: 120),
          ),
          const SizedBox(height: 10),
          ...List.generate(3, (_) => Padding(
            padding: const EdgeInsets.fromLTRB(12, 0, 12, 12),
            child: AnimatedBuilder(
              animation: _anim,
              builder: (_, __) => Container(
                height: 130,
                decoration: BoxDecoration(
                  color: Colors.grey.withValues(alpha: _anim.value * 0.15),
                  borderRadius: BorderRadius.circular(18),
                ),
              ),
            ),
          )),
        ],
        ),
      ),
    ),
  );
}
