//go:build darwin && cgo && desktop_menu

package helper

import (
	"slices"
	"strings"
	"testing"
)

func macActionTitles(items []macItem) []string {
	var titles []string
	for _, item := range items {
		if item.run != nil {
			titles = append(titles, item.title)
		}
	}
	return titles
}

func TestMacMenuOnlyOpensPagesOnSelection(t *testing.T) {
	var calls []string
	items := macMenuItems(TrayOptions{
		OnOpenRoom:      func() { calls = append(calls, "room") },
		OnOpenWorkspace: func() { calls = append(calls, "workspace") },
		OnQuit:          func() { calls = append(calls, "quit") },
	})
	if len(calls) != 0 {
		t.Fatalf("menu construction invoked callbacks: %v", calls)
	}
	for _, item := range items {
		if item.run != nil {
			item.run()
		}
	}
	if !slices.Equal(calls, []string{"room", "workspace", "quit"}) {
		t.Fatalf("wrong menu actions: %v", calls)
	}
}

func TestMacMenuUploadControls(t *testing.T) {
	q := &uploadQueue{}
	for _, state := range []uploadState{uploadComplete, uploading, uploadPaused, preparing} {
		task := &uploadTask{}
		task.State, task.Size = state, 100
		q.tasks = append(q.tasks, task)
	}
	group, active := macUploads(q)
	cancel := "取消后台上传，保留已保存成片"
	want := [][]string{{"暂停上传", cancel}, {"继续上传", cancel}, {cancel}, nil}
	if active != 3 || len(group.children) != len(want) {
		t.Fatalf("active = %d, jobs = %d", active, len(group.children))
	}
	for i, job := range group.children {
		if got := macActionTitles(job.children); !slices.Equal(got, want[i]) {
			t.Errorf("%q actions = %v, want %v", job.title, got, want[i])
		}
	}
}

func TestMacMenuOfflineStop(t *testing.T) {
	enabled := offlineStatus{Enabled: true, Jobs: []offlineJob{{Status: "cutting", Percent: 37, Name: "录像.mp4"}}}
	items := macOfflineItems(enabled, nil)
	if !strings.Contains(items[0].title, "37%") || !slices.Equal(macActionTitles(items), []string{"停止本机剪辑…"}) {
		t.Fatalf("active cut: %v", items)
	}
	if actions := macActionTitles(macOfflineItems(offlineStatus{}, nil)); len(actions) > 0 {
		t.Fatalf("disabled queue should have no actions: %v", actions)
	}
	stops := 0
	pending := macOfflineItems(offlineStatus{StopPending: true}, func() error { stops++; return nil })
	if !slices.Equal(macActionTitles(pending), []string{"重试停止本机剪辑"}) {
		t.Fatalf("missing stop retry: %v", pending)
	}
	pending[len(pending)-1].run()
	if stops != 1 {
		t.Fatalf("stop attempts = %d", stops)
	}
}
