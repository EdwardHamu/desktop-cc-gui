const zh = {
  patch: "修改数据", receipt: "查询回执", create: "创建网页", edit: "修改源码", rollback: "回退源码", publish: "发布网页",
  review: "查看变更", source: "源码版本", data: "数据版本", items: (n: number) => `${n} 项`,
};

const en: typeof zh = {
  patch: "Change data", receipt: "Check receipt", create: "Create page", edit: "Edit source", rollback: "Roll back source", publish: "Publish page",
  review: "View changes", source: "Source revision", data: "Data revision", items: n => `${n} ${n === 1 ? "item" : "items"}`,
};

const ko: typeof zh = {
  patch: "데이터 수정", receipt: "처리 결과 조회", create: "페이지 만들기", edit: "소스 수정", rollback: "소스 롤백", publish: "페이지 게시",
  review: "변경 사항 보기", source: "소스 버전", data: "데이터 버전", items: n => `${n}개 항목`,
};

export function webCardLabels(language: string) {
  return language === "en" ? en : language === "ko" ? ko : zh;
}
