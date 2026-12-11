import 'package:diceup/data/online/game_socket_client.dart';
import 'package:flutter_test/flutter_test.dart';

/// OrderedEventBuffer (FR-51, SDD §12.6): the client applies
/// broadcasts in sequence order and ignores any event whose `seq`
/// is not exactly last+1, requesting a snapshot on a gap.
void main() {
  test('applies events in order', () {
    final gaps = <int>[];
    final applied = <int>[];
    final buffer = OrderedEventBuffer(onGap: gaps.add);
    buffer.apply(1, () => applied.add(1));
    buffer.apply(2, () => applied.add(2));
    buffer.apply(3, () => applied.add(3));
    expect(applied, [1, 2, 3]);
    expect(buffer.lastSeq, 3);
    expect(gaps, isEmpty);
  });

  test('ignores stale and duplicate seqs', () {
    final gaps = <int>[];
    final applied = <int>[];
    final buffer = OrderedEventBuffer(onGap: gaps.add);
    buffer.apply(1, () => applied.add(1));
    buffer.apply(2, () => applied.add(2));
    buffer.apply(2, () => applied.add(99));
    buffer.apply(1, () => applied.add(99));
    expect(applied, [1, 2]);
    expect(gaps, isEmpty);
  });

  test('on a gap, requests a snapshot once and does NOT apply', () {
    final gaps = <int>[];
    final applied = <int>[];
    final buffer = OrderedEventBuffer(onGap: gaps.add);
    buffer.apply(1, () => applied.add(1));
    buffer.apply(2, () => applied.add(2));
    // seq 3 never arrives: seq 4 gaps, and further gapped events
    // are dropped silently — one snapshot ask per gap, not one per
    // dropped event.
    buffer.apply(4, () => applied.add(4));
    buffer.apply(5, () => applied.add(5));
    buffer.apply(6, () => applied.add(6));
    expect(applied, [1, 2]);
    expect(gaps, [2]);
    expect(buffer.lastSeq, 2);
    expect(buffer.resyncPending, isTrue);
    // The snapshot is the only heal: the missed event never arrives
    // late on its own. Resyncing to the snapshot's seq lets the next
    // event apply, and older seqs are duplicates now.
    buffer.resync(4);
    expect(buffer.lastSeq, 4);
    expect(buffer.resyncPending, isFalse);
    buffer.apply(3, () => applied.add(3));
    buffer.apply(4, () => applied.add(99));
    buffer.apply(5, () => applied.add(5));
    expect(applied, [1, 2, 5]);
    expect(gaps, [2]);
  });

  test('resync advances lastSeq monotonically and never rewinds', () {
    final gaps = <int>[];
    final buffer = OrderedEventBuffer(onGap: gaps.add);
    buffer.apply(1, () {});
    buffer.apply(2, () {});
    buffer.apply(3, () {});
    // A stale (out-of-order) snapshot reply must not rewind.
    buffer.resync(2);
    expect(buffer.lastSeq, 3);
    buffer.resync(5);
    expect(buffer.lastSeq, 5);
    buffer.resync(4);
    expect(buffer.lastSeq, 5);
    expect(gaps, isEmpty);
  });

  test('a new gap after resync fires onGap again', () {
    final gaps = <int>[];
    final applied = <int>[];
    final buffer = OrderedEventBuffer(onGap: gaps.add);
    buffer.apply(1, () => applied.add(1));
    buffer.apply(2, () => applied.add(2));
    buffer.apply(4, () => applied.add(4));
    expect(gaps, [2]);
    buffer.resync(4);
    buffer.apply(6, () => applied.add(6));
    expect(gaps, [2, 4]);
    expect(buffer.resyncPending, isTrue);
    buffer.resync(6);
    buffer.apply(7, () => applied.add(7));
    expect(applied, [1, 2, 7]);
    expect(gaps, [2, 4]);
  });

  test('reset clears lastSeq and the pending resync', () {
    final gaps = <int>[];
    final applied = <int>[];
    final buffer = OrderedEventBuffer(onGap: gaps.add);
    buffer.apply(1, () => applied.add(1));
    buffer.apply(2, () => applied.add(2));
    buffer.apply(4, () => applied.add(4));
    expect(buffer.resyncPending, isTrue);
    buffer.reset();
    expect(buffer.lastSeq, 0);
    expect(buffer.resyncPending, isFalse);
    buffer.apply(1, () => applied.add(1));
    buffer.apply(3, () => applied.add(3));
    expect(applied, [1, 2, 1]);
    expect(gaps, [2, 1]);
  });

  test('socketUrlFor strips the /v1 prefix and appends /game', () {
    expect(
      GameSocketClient.socketUrlFor('http://127.0.0.1:3000/v1'),
      'http://127.0.0.1:3000/game',
    );
    expect(
      GameSocketClient.socketUrlFor('http://10.0.2.2:3000/v1'),
      'http://10.0.2.2:3000/game',
    );
  });
}
