export const studioCardTranslations = {
  zh: {
    actions: {
      catalog: "查看目录", inspect: "查看配置", logs: "查看日志", history: "查看历史",
      create: "创建草稿", update: "更新草稿", validate: "检查格式", preview: "预览样例",
      test: "隔离测试", diff: "比较版本", publish: "发布", rollback: "回滚",
      enable: "启用", disable: "停用", uninstall: "卸载", verify: "验证应用", open: "打开应用",
    },
    states: {
      running: "进行中", failed: "失败", unknown: "未取得有效结果", done: "已完成",
      pending: "待审批", applied: "已应用", rejected: "已拒绝", draft: "草稿已保存",
      verified: "验证通过", preview: "预览已就绪", open: "可打开",
    },
    checks: "检查结果",
    checkNames: {
      schema: "格式", compatibility: "兼容性", sample_add: "添加样例", sample_list: "读取样例",
      installed_spec: "已安装配置", installed_revision: "已安装版本", enabled_state: "启用状态", version_history: "版本历史",
    },
    preview: "查看预览", review: "前往审批", open: "打开应用", history: "版本历史", edit: "继续修改",
    pendingHint: "这是提交时的状态。请在工作台核对当前请求和权限。",
  },
  en: {
    actions: {
      catalog: "List apps", inspect: "Inspect app", logs: "Read logs", history: "Read history",
      create: "Create draft", update: "Update draft", validate: "Validate format", preview: "Preview samples",
      test: "Run isolated tests", diff: "Compare versions", publish: "Publish", rollback: "Roll back",
      enable: "Enable", disable: "Disable", uninstall: "Uninstall", verify: "Verify app", open: "Open app",
    },
    states: {
      running: "Running", failed: "Failed", unknown: "No valid result", done: "Completed",
      pending: "Awaiting approval", applied: "Applied", rejected: "Rejected", draft: "Draft saved",
      verified: "Verified", preview: "Preview ready", open: "Ready to open",
    },
    checks: "Check results",
    checkNames: {
      schema: "Schema", compatibility: "Compatibility", sample_add: "Add sample", sample_list: "List samples",
      installed_spec: "Installed spec", installed_revision: "Installed revision", enabled_state: "Enabled state", version_history: "Version history",
    },
    preview: "See preview", review: "Review request", open: "Open app", history: "Version history", edit: "Continue editing",
    pendingHint: "Status at submission. Review the current request and permissions in AI Studio.",
  },
  ko: {
    actions: {
      catalog: "목록 조회", inspect: "설정 확인", logs: "로그 조회", history: "이력 조회",
      create: "초안 만들기", update: "초안 수정", validate: "형식 검사", preview: "샘플 미리 보기",
      test: "격리 테스트", diff: "버전 비교", publish: "게시", rollback: "롤백",
      enable: "활성화", disable: "비활성화", uninstall: "제거", verify: "앱 검증", open: "앱 열기",
    },
    states: {
      running: "진행 중", failed: "실패", unknown: "유효한 결과 없음", done: "완료",
      pending: "승인 대기 중", applied: "적용됨", rejected: "거절됨", draft: "초안 저장됨",
      verified: "검증 통과", preview: "미리 보기 준비 완료", open: "열기 준비 완료",
    },
    checks: "검사 결과",
    checkNames: {
      schema: "형식", compatibility: "호환성", sample_add: "샘플 추가", sample_list: "샘플 조회",
      installed_spec: "설치된 설정", installed_revision: "설치된 버전", enabled_state: "활성화 상태", version_history: "버전 기록",
    },
    preview: "미리 보기", review: "승인 요청 검토", open: "앱 열기", history: "버전 기록", edit: "계속 수정",
    pendingHint: "제출 당시 상태입니다. AI 스튜디오에서 현재 요청과 권한을 확인하세요.",
  },
};
