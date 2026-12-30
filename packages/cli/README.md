# Paidmark

Your client pays, the file opens. Invoices on Stellar that hold the price until the finished work is in the client's hands.

```bash
npx -y https://paidmark.onrender.com/paidmark.tgz try
```

About a minute, no account, no keys to bring, test money only. The command sells a file on Stellar Testnet: the client pays from an ordinary wallet and gets back what it paid too much, the file arrives locked, the key goes on the ledger, and the seller is paid. Then both sides cheat. The client calls a good file broken, and the contract refuses the claim. Another seller hides one broken piece in a file, and the contract sends all the money back. Every step is a transaction you can open.

| Command | What it does |
|---|---|
| `try <file>` | The same with a file of your own. It stays on your computer |
| `invoice <id>` | Any invoice as the contract holds it, with its receipts |
| `audit` | Recomputes every invoice and compares the sum with the money in the contract |
| `rescue <file>` | What a recovery file can still reach, without Paidmark's server |
| `help` | All commands |

Source, contracts and proofs: https://github.com/bck-stack/paidmark
