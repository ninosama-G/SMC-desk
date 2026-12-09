
name: walkforward
on:
  workflow_dispatch:
    inputs:
      days:
        description: 'Days of history to download (needs train + test + a few steps)'
        default: '390'
      train:
        description: 'Train window in days'
        default: '180'
      test:
        description: 'Test window in days'
        default: '60'
      step:
        description: 'Step between windows in days'
        default: '30'
  schedule:
    - cron: '0 4 1 * *'   # monthly, 1st at 04:00 UTC
permissions:
  contents: read
jobs:
  walkforward:
    runs-on: ubuntu-latest
    timeout-minutes: 60
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 20
      - run: node walkforward.test.js
      - run: node walkforward.js
        env:
          TG_TOKEN: ${{ secrets.TG_TOKEN }}
          TG_CHAT: ${{ secrets.TG_CHAT }}
          WF_DAYS: ${{ inputs.days || '390' }}
          WF_TRAIN: ${{ inputs.train || '180' }}
          WF_TEST: ${{ inputs.test || '60' }}
          WF_STEP: ${{ inputs.step || '30' }}
