### 모델과 effort (Antigravity)

메인 세션의 모델과 effort는 사용자가 정한 값을 따른다. 스스로 바꾸지 않는다.
서브에이전트나 별도 실행에 모델을 정할 때는 역할에 맞춘다.

- 짧은 탐색·결과 판독: Gemini 4 Hydrogen, effort low 또는 medium.
- 일반 구현·리팩터링: Gemini 4 Carbon, effort medium. 변경 범위가 넓거나 검증이 까다로우면 high.
- 어려운 원인 분석·설계: Gemini 4 Neon, effort high. high로 부족할 때만 xhigh.
- 정해진 시험은 모델에 맡기지 않고 명령을 직접 실행한다. 결과 해석이 필요할 때만 Hydrogen을 쓴다.

모델 ID는 agy models나 /model에 실제로 보이는 것을 따른다. 쓸 수 없거나 한도에 닿으면
더 비싼 모델이나 유료 크레딧으로 조용히 바꾸지 않고 실제로 쓴 값과 이유를 알린다.
서브에이전트의 model: inherit는 부모 모델을 그대로 쓴다. 탐색을 Hydrogen으로 돌리려면 모델을 명시한다.
/boost, /swarm, /teamwork는 사용자가 요청할 때만 쓴다.

### 컨텍스트 (Antigravity)

얼마나 찼는지는 /context로 본다. 한 단계가 끝났는데 같은 일을 이어 가야 하면 그 경계에서 /compact로 요약한다.
/compact 뒤에 붙인 글은 요약 초점이 아니라 요약 뒤에 바로 처리할 다음 요청이다.
작업 하나가 끝나면 docs/handoff.md가 최신인지 확인하고 /new나 새 탭을 사용자에게 제안한다.
여러 작업이 동시에 돌 때는 최신 세션을 고르는 agy -c 대신 /resume <ID>로 이어 간다.
