import { Button } from '../../../components/Button/Button'
import { Tabs } from '../../../components/Tabs/Tabs'
import { Tag } from '../../../components/Tag/Tag'
import { GeneralDecentraland } from '../../../foundations/icons'
import styles from './BountyPage.module.css'

export function BountyPage() {
  return (
    <main className={styles.page} lang="en">
      <header className={styles.hero}>
        <div className={styles.container}>
          <div className={styles.eyebrow}>
            <GeneralDecentraland size={32} aria-hidden="true" /> DECENTRALAND SECURITY
          </div>
          <div className={styles.titleRow}>
            <h1>Bug Bounty Program</h1>
            <Tag className={styles.liveBadge} variant="category" tone="success">
              Live
            </Tag>
          </div>
          <p className={styles.subtitle}>Help protect a world built and owned by its users.</p>
          <div className={styles.tags} aria-label="Program categories">
            {['ETH', 'Polygon', 'Infrastructure', 'Gaming', 'Solidity'].map((category) => (
              <Tag key={category} variant="category">
                {category}
              </Tag>
            ))}
          </div>
          <dl className={styles.metrics}>
            <div className={styles.metric}>
              <dt>Maximum Bounty</dt>
              <dd>$250,000</dd>
            </div>
          </dl>
          <div className={styles.requirements}>
            <ul>
              <li>PoC Required</li>
              <li>KYC required</li>
            </ul>
            <Button href="#reporting" variant="primary">
              Reporting guidance
            </Button>
          </div>
          <div className={styles.snapshot}>
            <p>
              Reward figures differ between the table and the narrative.{' '}
              <a className={styles.link} href="#severity">
                Read the reward discrepancy
              </a>{' '}
              before relying on a figure.
            </p>
          </div>
        </div>
      </header>
      <nav className={styles.sectionNav} aria-label="Program sections">
        <div className={styles.container}>
          <Tabs mode="navigation" href="#information" label="Information" />
          <Tabs mode="navigation" href="#scope" label="Scope" />
          <Tabs mode="navigation" href="#resources" label="Resources" />
        </div>
      </nav>
      <div className={[styles['container'], styles['content-grid']].join(' ')} id="information">
        <div className={styles['content']}>
          <section id="rewards" aria-labelledby="rewards-heading">
            <h2 id="rewards-heading">Rewards</h2>
            <p className={styles['notice']}>
              Decentraland provides rewards in <b>MANA, USDT</b> on <b>Ethereum</b>, denominated in
              USD.
            </p>
            <h3>Rewards by Threat Level</h3>
            <div className={styles['reward-group']}>
              <h4 className={styles['group-title']}>Smart Contract</h4>
              <div className={styles['reward-grid']}>
                <div className={[styles['reward'], styles['high']].join(' ')}>
                  <h4>High</h4>
                  <div className={styles['amounts']}>
                    {' '}
                    <strong>Max: $250,000</strong>
                    <span>Min: $5,000</span>
                  </div>
                  <p>Primacy of Rules</p>
                </div>
                <div className={[styles['reward'], styles['medium']].join(' ')}>
                  <h4>Medium</h4>
                  <div className={styles['amounts']}>
                    {' '}
                    <strong>Max: $5,000</strong>
                    <span>Min: $1,000</span>
                  </div>
                  <p>Primacy of Rules</p>
                </div>
              </div>
            </div>
            <div className={styles['reward-group']}>
              <h4 className={styles['group-title']}>Websites and Applications</h4>
              <div className={styles['reward-grid']}>
                <div className={[styles['reward'], styles['critical']].join(' ')}>
                  <h4>Critical</h4>
                  <div className={styles['amounts']}>
                    {' '}
                    <strong>Max: $3,000</strong>
                    <span>Min: $1,000</span>
                  </div>
                  <p>Primacy of Rules</p>
                </div>
                <div className={[styles['reward'], styles['high']].join(' ')}>
                  <h4>High</h4>
                  <div className={styles['amounts']}>
                    {' '}
                    <strong>Max: $1,000</strong>
                    <span>Min: $500</span>
                  </div>
                  <p>Primacy of Rules</p>
                </div>
                <div className={[styles['reward'], styles['medium']].join(' ')}>
                  <h4>Medium</h4>
                  <div className={styles['amounts']}>
                    <strong>Max: $500</strong>
                    <span>Min: $100</span>
                  </div>
                  <p>Primacy of Rules</p>
                </div>
              </div>
            </div>
            <div className={styles['body-panel']}>
              <span className={styles['panel-label']}>Reward assessment</span>
              <div className={styles['prose']}>
                <p>
                  The program uses a simplified 5-level severity scale, with separate scales for
                  websites/apps, smart contracts, and blockchains/DLTs, focusing on the impact of
                  the vulnerability reported.
                </p>
                <p>
                  Severity and rewards reflect the demonstrated real-world impact in the affected
                  asset's current operating context, including its use and exposure and the users,
                  data, or funds at risk. The vulnerability category is considered alongside these
                  factors when determining the final severity and reward.
                </p>
                <p>
                  All web/app bug reports must come with a PoC with an end-effect impacting an
                  asset-in-scope in order to be considered for a reward. All Smart Contract bug
                  reports require a PoC and a suggestion for a fix to be eligible for a reward.
                  Explanations and statements are not accepted as PoC and code is required.
                </p>
                <p>
                  High smart contract vulnerabilities to be calculated as <strong>0.1%</strong> of
                  the economic damage and capped at USD 500,000, primarily taking into consideration
                  funds at risk, but also PR and branding aspects, at the discretion of the team.
                  However, there is a minimum reward of <strong>USD 20,000</strong>.
                </p>
                <p>
                  All other rewards for the bug bounty program are scaled based on an internally
                  established team criteria, taking into account the exploitability of the bug, the
                  impact it causes, and the likelihood of the vulnerability presenting itself, which
                  is especially factored in with bug reports requiring multiple conditions to be met
                  that are currently not in-place. However, there is a minimum reward of USD 1 000
                  for each severity level for smart contracts, rewards will be provided at the
                  determined fair value by the team depending on these conditions, assuming that the
                  bug report is in-scope of the bug bounty program.
                </p>
                <p>
                  Decentraland has combined Critical and High Smart Contract impacts together,
                  please refer to the High Smart Contract rewards and impacts respectively.
                </p>
                <p>The following vulnerabilities are not eligible for a reward:</p>
                <ul>
                  <li>
                    Estate: The{' '}
                    <a
                      className={styles.link}
                      href="https://github.com/decentraland/land/blob/master/contracts/estate/EstateRegistry.sol#L317"
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      getFingerprint
                    </a>{' '}
                    function can run out of gas for Estates bigger than 4000 LANDs.
                  </li>
                  <li>Collections: Missing the ERC165 interface registration.</li>
                  <li>
                    All vulnerabilities marked in{' '}
                    <a
                      className={styles.link}
                      href="https://github.com/decentraland/smart-contract-audits"
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      https://github.com/decentraland/smart-contract-audits
                    </a>
                  </li>
                </ul>
                <p>
                  Decentraland requires KYC to be done for all bug bounty hunters submitting a
                  report and wanting a reward. The information needed are Name, Mailing Address and
                  any ID. The collection of this information will be done by the Decentraland team.
                </p>
                <p>
                  Payouts are handled by the <strong>Decentraland</strong> team directly and are
                  denominated in USD. However, payouts are done in <strong>MANA and USDT</strong>,
                  with a minimum of 20% to be done in USDT.
                </p>
              </div>
            </div>
            <div className={styles['center']}>
              <Button href="#scope" variant="secondary">
                Scope details ↓
              </Button>
            </div>
          </section>
          <section id="scope" aria-labelledby="scope-heading">
            <h2 id="scope-heading">Assets in scope</h2>
            <p className={styles['notice']}>
              <strong>81 entries: 60 smart contracts and 21 websites/applications.</strong> All
              entries are shown below. They represent 65 distinct URLs; repeated entries from the
              saved program are retained.
            </p>
            <div className={[styles['plain-panel'], styles['prose']].join(' ')}>
              <p>
                Only assets in these tables are in scope. The program follows{' '}
                <strong>Primacy of Rules</strong>: an asset and a listed qualifying impact must both
                match the program rules.
              </p>
              <p>
                If a listed impact affects another asset managed by Decentraland that is absent from
                the tables, the saved program encourages submitting it for the project’s
                consideration. This does not automatically make that asset in scope or guarantee a
                reward.
              </p>
              <p>
                <a className={styles.link} href="#smart-contract-assets">
                  Smart contracts (60)
                </a>{' '}
                ·{' '}
                <a className={styles.link} href="#web-app-assets">
                  Websites and applications (21)
                </a>{' '}
                ·{' '}
                <a className={styles.link} href="#severity">
                  Severity and qualifying impacts
                </a>{' '}
                ·{' '}
                <a className={styles.link} href="#out-of-scope">
                  Out of scope
                </a>
              </p>
            </div>
            <h3 id="smart-contract-assets">Smart contracts — 60 entries</h3>
            <div
              className={styles.tableWrap}
              role="region"
              tabIndex={0}
              aria-label="Assets in scope table"
            >
              <table className={styles['scope-table']}>
                <caption>Smart contracts in scope</caption>
                <thead>
                  <tr>
                    <th scope="col">Asset</th>
                    <th scope="col">Address / URL</th>
                    <th scope="col">Added (UTC)</th>
                  </tr>
                </thead>
                <tbody>
                  <tr data-asset-id="24Esrb8lfc3jwweS901NYx">
                    <th scope="row">
                      Mana<small>Ethereum</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://etherscan.io/address/0x0f5d2fb29fb7d3cfee444a200298f468908cc942"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://etherscan.io/address/0x0f5d2fb29fb7d3cfee444a200298f468908cc942
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2022-06-17T06:49:10.610Z">2022-06-17 06:49:10 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="1zz5mCofmYVOWGcnzISscP">
                    <th scope="row">
                      LAND Proxy<small>Ethereum</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://etherscan.io/address/0xf87e31492faf9a91b02ee0deaad50d51d56d5d4d"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://etherscan.io/address/0xf87e31492faf9a91b02ee0deaad50d51d56d5d4d
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2022-06-17T06:49:26.012Z">2022-06-17 06:49:26 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="1RsgqX39pqRSCoQQ4gWmZq">
                    <th scope="row">
                      ESTATE Proxy<small>Ethereum</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://etherscan.io/address/0x959e104e1a4db6317fa58f8295f586e1a978c297"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://etherscan.io/address/0x959e104e1a4db6317fa58f8295f586e1a978c297
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2022-06-17T06:49:54.994Z">2022-06-17 06:49:54 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="2fKDY270jzaTVZzElwBvtm">
                    <th scope="row">
                      Marketplace Proxy<small>Ethereum</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://etherscan.io/address/0x8e5660b4ab70168b5a6feea0e0315cb49c8cd539#code"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://etherscan.io/address/0x8e5660b4ab70168b5a6feea0e0315cb49c8cd539#code
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2022-06-17T06:50:21.313Z">2022-06-17 06:50:21 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="3gJtxo6z81YymWQN7tE4Dn">
                    <th scope="row">
                      Bid<small>Ethereum</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://etherscan.io/address/0xe479dfd9664c693b2e2992300930b00bfde08233"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://etherscan.io/address/0xe479dfd9664c693b2e2992300930b00bfde08233
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2022-06-17T06:50:49.118Z">2022-06-17 06:50:49 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="dtKsznylpORlyg8lJlPrG">
                    <th scope="row">
                      DCL Name Registrar<small>Ethereum</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://etherscan.io/address/0x2a187453064356c898cae034eaed119e1663acb8"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://etherscan.io/address/0x2a187453064356c898cae034eaed119e1663acb8
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2022-06-17T06:51:02.781Z">2022-06-17 06:51:02 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="26DnhKLjnvo8hd7N745kqr">
                    <th scope="row">
                      DCL Name Controller<small>Ethereum</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://etherscan.io/address/0x6843291bd86857d97f0d269e698939fb10d60772"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://etherscan.io/address/0x6843291bd86857d97f0d269e698939fb10d60772
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2022-06-17T06:51:16.679Z">2022-06-17 06:51:16 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="3BcaMBNVBz28AJSTnnjibU">
                    <th scope="row">
                      Collections V1 Implementation<small>Ethereum</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://etherscan.io/address/0xc04528c14c8ffd84c7c1fb6719b4a89853035cdd"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://etherscan.io/address/0xc04528c14c8ffd84c7c1fb6719b4a89853035cdd
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2022-06-17T06:51:32.996Z">2022-06-17 06:51:32 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="4buM9NphGbPQtzDqcUoMvT">
                    <th scope="row">
                      Collections V1.1 Implementation<small>Ethereum</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://etherscan.io/address/0xecf073f91101ce5628669c487aee8f5822a101b1"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://etherscan.io/address/0xecf073f91101ce5628669c487aee8f5822a101b1
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2022-06-17T06:52:57.572Z">2022-06-17 06:52:57 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="4Pp6X027Q2116bwXOBy0qL">
                    <th scope="row">
                      Vesting Batch Factory<small>Ethereum</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://etherscan.io/address/0xc57185366bcda81cde363380e2099758712038d0"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://etherscan.io/address/0xc57185366bcda81cde363380e2099758712038d0
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2022-06-17T06:53:12.108Z">2022-06-17 06:53:12 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="7ApP8S5XS3AK6HhGHf86c7">
                    <th scope="row">
                      Vesting Factory<small>Ethereum</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://etherscan.io/address/0xe357273545c152f07afe2c38257b7b653fd3f6d0"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://etherscan.io/address/0xe357273545c152f07afe2c38257b7b653fd3f6d0
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2022-06-17T06:53:26.824Z">2022-06-17 06:53:26 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="4Kr4Rbtsx8ZsSfthGkgoAB">
                    <th scope="row">
                      Vesting implementation<small>Ethereum</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://etherscan.io/address/0x42f32e19365d8045661a006408cc6d1064039fbf"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://etherscan.io/address/0x42f32e19365d8045661a006408cc6d1064039fbf
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2022-06-17T06:53:40.306Z">2022-06-17 06:53:40 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="1Td0C5C2R7Tm9n8dg843QL">
                    <th scope="row">
                      Periodic Vesting Implementation<small>Ethereum</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://etherscan.io/address/0xb76b389cd04595321d51f575f5d950df1cef3dd7"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://etherscan.io/address/0xb76b389cd04595321d51f575f5d950df1cef3dd7
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2022-12-07T19:29:50.576Z">2022-12-07 19:29:50 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="6g7pjau21c5PurahJH3DPd">
                    <th scope="row">
                      Owneable Batch vesting<small>Ethereum</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://etherscan.io/address/0x24b18ac1c0cc1cfa14b03fe5c4580ab85191608a"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://etherscan.io/address/0x24b18ac1c0cc1cfa14b03fe5c4580ab85191608a
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2022-12-07T19:30:04.046Z">2022-12-07 19:30:04 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="7ieWO0Plb0SD3Gei6UpWSv">
                    <th scope="row">
                      Rentals Proxy<small>Ethereum</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://etherscan.io/address/0x3a1469499d0be105d4f77045ca403a5f6dc2f3f5"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://etherscan.io/address/0x3a1469499d0be105d4f77045ca403a5f6dc2f3f5
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2022-12-07T19:30:26.309Z">2022-12-07 19:30:26 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="7z0YHrSTtMp2J1kcppYLJL">
                    <th scope="row">
                      Rentals Proxy Admin <small>Ethereum</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://etherscan.io/address/0xb49882c17281d3451972ae7e476cb3e0698af712"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://etherscan.io/address/0xb49882c17281d3451972ae7e476cb3e0698af712
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2022-12-07T19:30:44.428Z">2022-12-07 19:30:44 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="4SAE6NLVN8AKwmC1h93COx">
                    <th scope="row">
                      Rentals Implementation<small>Ethereum</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://etherscan.io/address/0xe90636e24d8faf02aa0e01c26d72dab9629865cb"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://etherscan.io/address/0xe90636e24d8faf02aa0e01c26d72dab9629865cb
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2022-12-07T19:31:02.121Z">2022-12-07 19:31:02 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="5FZcoJ5Aq2iaf327znW2Ib">
                    <th scope="row">
                      Mana Polygon Implementation<small>Polygon</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://polygonscan.com/address/0x7ffb3d637014488b63fb9858e279385685afc1e2#code"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://polygonscan.com/address/0x7ffb3d637014488b63fb9858e279385685afc1e2#code
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2022-06-17T06:54:06.509Z">2022-06-17 06:54:06 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="2Opn5m129UgSA2F25vYOLA">
                    <th scope="row">
                      Collections V2 Factory<small>Polygon</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://polygonscan.com/address/0xB549B2442b2BD0a53795BC5cDcBFE0cAF7ACA9f8"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://polygonscan.com/address/0xB549B2442b2BD0a53795BC5cDcBFE0cAF7ACA9f8
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2022-06-17T06:54:20.089Z">2022-06-17 06:54:20 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="3I6w3CPOFeRcRkZJS6pNiz">
                    <th scope="row">
                      Collection V2 Implementation<small>Polygon</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://polygonscan.com/address/0x006080C6061C4aF79b39Da0842a3a22A7b3f185e"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://polygonscan.com/address/0x006080C6061C4aF79b39Da0842a3a22A7b3f185e
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2022-06-17T06:54:35.514Z">2022-06-17 06:54:35 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="56pkV31QFR3jqEJcS1TBsN">
                    <th scope="row">
                      Rarities<small>Polygon</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://polygonscan.com/address/0x17113b44fdd661A156cc01b5031E3aCF72c32EB3"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://polygonscan.com/address/0x17113b44fdd661A156cc01b5031E3aCF72c32EB3
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2022-06-17T06:54:50.539Z">2022-06-17 06:54:50 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="5Af2SatlnEY4kXnCRck0RR">
                    <th scope="row">
                      Rarities with Oracle<small>Polygon</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://polygonscan.com/address/0xA9158E22F89Bb3F69c5600338895Cb5FB81e5090"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://polygonscan.com/address/0xA9158E22F89Bb3F69c5600338895Cb5FB81e5090
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2022-06-17T06:55:02.330Z">2022-06-17 06:55:02 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="6M089iiBmw00B5nHtCdORj">
                    <th scope="row">
                      Committee<small>Polygon</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://polygonscan.com/address/0xaeec95a8aa671a6d3fec56594827d7804964fa70"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://polygonscan.com/address/0xaeec95a8aa671a6d3fec56594827d7804964fa70
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2022-06-17T06:55:15.373Z">2022-06-17 06:55:15 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="5Ue0rzCV3LiRntHzLKiCZs">
                    <th scope="row">
                      Collections Manager<small>Polygon</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://polygonscan.com/address/0x9D32AaC179153A991e832550d9F96441Ea27763A#code"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://polygonscan.com/address/0x9D32AaC179153A991e832550d9F96441Ea27763A#code
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2022-06-17T06:55:30.163Z">2022-06-17 06:55:30 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="5sHk9atSaNXPJlBPyKYLSb">
                    <th scope="row">
                      Forwarder<small>Polygon</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://polygonscan.com/address/0xBF6755A83C0dCDBB2933A96EA778E00b717d7004"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://polygonscan.com/address/0xBF6755A83C0dCDBB2933A96EA778E00b717d7004
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2022-06-17T06:55:45.949Z">2022-06-17 06:55:45 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="4hzHx6R0ul7PZ6zMDojJQa">
                    <th scope="row">
                      Collections Store<small>Polygon</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://polygonscan.com/address/0x214ffC0f0103735728dc66b61A22e4F163e275ae"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://polygonscan.com/address/0x214ffC0f0103735728dc66b61A22e4F163e275ae
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2022-06-17T06:56:00.127Z">2022-06-17 06:56:00 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="RAjgn8i2VV6P3iPbsT1Aj">
                    <th scope="row">
                      Marketplace<small>Polygon</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://polygonscan.com/address/0x02080031b45A3c67d338Dd4A2CC309D28756A160"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://polygonscan.com/address/0x02080031b45A3c67d338Dd4A2CC309D28756A160
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2022-06-17T06:56:14.971Z">2022-06-17 06:56:14 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="3ACAee6mJSZ00xrwW5IKaf">
                    <th scope="row">
                      Marketplace V2<small>Polygon</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://polygonscan.com/address/0x480a0f4e360E8964e68858Dd231c2922f1df45Ef"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://polygonscan.com/address/0x480a0f4e360E8964e68858Dd231c2922f1df45Ef
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2022-06-17T06:56:29.593Z">2022-06-17 06:56:29 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="1JZOLjVbsURyNU4VyG9dxB">
                    <th scope="row">
                      Royalties manager<small>Polygon</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://polygonscan.com/address/0x90958D4531258ca11D18396d4174a007edBc2b42"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://polygonscan.com/address/0x90958D4531258ca11D18396d4174a007edBc2b42
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2022-06-17T06:56:42.510Z">2022-06-17 06:56:42 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="7MW1Nejug166qYvbPBh5Oe">
                    <th scope="row">
                      Bids<small>Polygon</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://polygonscan.com/address/0xb96697FA4A3361Ba35B774a42c58dACcaAd1B8E1"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://polygonscan.com/address/0xb96697FA4A3361Ba35B774a42c58dACcaAd1B8E1
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2022-06-17T06:56:58.159Z">2022-06-17 06:56:58 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="5W3QNimFlvMQoPlLxlLzHo">
                    <th scope="row">
                      Chainlink Oracle<small>Polygon</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://polygonscan.com/address/0x1a91dd8d4eeddc2fac31f36818604b7093dc95e0"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://polygonscan.com/address/0x1a91dd8d4eeddc2fac31f36818604b7093dc95e0
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2022-06-17T06:57:12.652Z">2022-06-17 06:57:12 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="5AGNLuDmkOodeJ7GZCIpKF">
                    <th scope="row">
                      TPR Admin<small>Polygon</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://polygonscan.com/address/0xF44063d872C88eEBab2EFC0318194e75a5218C1E"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://polygonscan.com/address/0xF44063d872C88eEBab2EFC0318194e75a5218C1E
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2022-06-17T06:57:26.153Z">2022-06-17 06:57:26 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="1W1zfGYZzAS9XMCJHw8dRi">
                    <th scope="row">
                      TPR Proxy<small>Polygon</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://polygonscan.com/address/0x1C436C1EFb4608dFfDC8bace99d2B03c314f3348"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://polygonscan.com/address/0x1C436C1EFb4608dFfDC8bace99d2B03c314f3348
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2022-06-17T06:57:39.781Z">2022-06-17 06:57:39 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="5ikw9tDNf8mHxU4BBYVkkG">
                    <th scope="row">
                      TPR Implementation<small>Polygon</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://polygonscan.com/address/0x1f8063CC04398Be214a7d8dD25B6b6e2b870d99e"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://polygonscan.com/address/0x1f8063CC04398Be214a7d8dD25B6b6e2b870d99e
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2022-06-17T06:57:53.747Z">2022-06-17 06:57:53 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="7dIZgsaXoQ95dISZOT25Of">
                    <th scope="row">
                      Collections Factory V3<small>Polygon</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://polygonscan.com/address/0x3195e88aE10704b359764CB38e429D24f1c2f781"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://polygonscan.com/address/0x3195e88aE10704b359764CB38e429D24f1c2f781
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2022-06-17T06:58:06.748Z">2022-06-17 06:58:06 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="629B0N2Ps9cCrpoE1SA6tb">
                    <th scope="row">
                      Collections Upgradeable Beacon<small>Polygon</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://polygonscan.com/address/0xDDb3781Fff645325C8896AA1F067bAa381607ecc"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://polygonscan.com/address/0xDDb3781Fff645325C8896AA1F067bAa381607ecc
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2022-06-17T06:58:20.819Z">2022-06-17 06:58:20 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="2EKvlkhJs7dHb314QCCtb7">
                    <th scope="row">
                      Collection Coupon Discount<small>Polygon</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://polygonscan.com/address/0xc914507fe297b2dddd1232ac3a8903f1c125e794"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://polygonscan.com/address/0xc914507fe297b2dddd1232ac3a8903f1c125e794
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2024-12-16T07:52:11.109Z">2024-12-16 07:52:11 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="99566">
                    <th scope="row">
                      Marketplace V4<small>Polygon</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://polygonscan.com/address/0xa40b1d129b8906888720686f3a01921ddf37716f"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://polygonscan.com/address/0xa40b1d129b8906888720686f3a01921ddf37716f
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2026-04-21T22:07:02.792Z">2026-04-21 22:07:02 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="99567">
                    <th scope="row">
                      Credits Manager<small>Polygon</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://polygonscan.com/address/0x8b3a40ca1b6f5cafc99d112a4d02e897d1fd8cc5"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://polygonscan.com/address/0x8b3a40ca1b6f5cafc99d112a4d02e897d1fd8cc5
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2026-04-21T22:07:02.792Z">2026-04-21 22:07:02 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="99568">
                    <th scope="row">
                      Coupon Manager<small>Polygon</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://polygonscan.com/address/0x655fdfa91d69ea49f4ce1a8f7f7e2622c8630813"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://polygonscan.com/address/0x655fdfa91d69ea49f4ce1a8f7f7e2622c8630813
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2026-04-21T22:07:02.792Z">2026-04-21 22:07:02 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="99569">
                    <th scope="row">
                      Marketplace V4<small>Ethereum</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://etherscan.io/address/0x1b67d0e31eeb6b52d8eeed71d3616c2f5b33b8e7"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://etherscan.io/address/0x1b67d0e31eeb6b52d8eeed71d3616c2f5b33b8e7
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2026-04-21T22:07:02.792Z">2026-04-21 22:07:02 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="99570">
                    <th scope="row">
                      Marketplace V4<small>Polygon</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://polygonscan.com/address/0xa40b1d129b8906888720686f3a01921ddf37716f"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://polygonscan.com/address/0xa40b1d129b8906888720686f3a01921ddf37716f
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2026-04-21T22:07:13.293Z">2026-04-21 22:07:13 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="99571">
                    <th scope="row">
                      Credits Manager<small>Polygon</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://polygonscan.com/address/0x8b3a40ca1b6f5cafc99d112a4d02e897d1fd8cc5"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://polygonscan.com/address/0x8b3a40ca1b6f5cafc99d112a4d02e897d1fd8cc5
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2026-04-21T22:07:13.293Z">2026-04-21 22:07:13 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="99572">
                    <th scope="row">
                      Coupon Manager<small>Polygon</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://polygonscan.com/address/0x655fdfa91d69ea49f4ce1a8f7f7e2622c8630813"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://polygonscan.com/address/0x655fdfa91d69ea49f4ce1a8f7f7e2622c8630813
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2026-04-21T22:07:13.293Z">2026-04-21 22:07:13 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="99573">
                    <th scope="row">
                      Marketplace V4<small>Ethereum</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://etherscan.io/address/0x1b67d0e31eeb6b52d8eeed71d3616c2f5b33b8e7"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://etherscan.io/address/0x1b67d0e31eeb6b52d8eeed71d3616c2f5b33b8e7
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2026-04-21T22:07:13.293Z">2026-04-21 22:07:13 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="99574">
                    <th scope="row">
                      Marketplace V4<small>Polygon</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://polygonscan.com/address/0xa40b1d129b8906888720686f3a01921ddf37716f"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://polygonscan.com/address/0xa40b1d129b8906888720686f3a01921ddf37716f
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2026-04-21T22:07:23.928Z">2026-04-21 22:07:23 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="99575">
                    <th scope="row">
                      Credits Manager<small>Polygon</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://polygonscan.com/address/0x8b3a40ca1b6f5cafc99d112a4d02e897d1fd8cc5"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://polygonscan.com/address/0x8b3a40ca1b6f5cafc99d112a4d02e897d1fd8cc5
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2026-04-21T22:07:23.928Z">2026-04-21 22:07:23 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="99576">
                    <th scope="row">
                      Coupon Manager<small>Polygon</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://polygonscan.com/address/0x655fdfa91d69ea49f4ce1a8f7f7e2622c8630813"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://polygonscan.com/address/0x655fdfa91d69ea49f4ce1a8f7f7e2622c8630813
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2026-04-21T22:07:23.928Z">2026-04-21 22:07:23 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="99577">
                    <th scope="row">
                      Marketplace V4<small>Ethereum</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://etherscan.io/address/0x1b67d0e31eeb6b52d8eeed71d3616c2f5b33b8e7"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://etherscan.io/address/0x1b67d0e31eeb6b52d8eeed71d3616c2f5b33b8e7
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2026-04-21T22:07:23.928Z">2026-04-21 22:07:23 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="99578">
                    <th scope="row">
                      Marketplace V4<small>Polygon</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://polygonscan.com/address/0xa40b1d129b8906888720686f3a01921ddf37716f"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://polygonscan.com/address/0xa40b1d129b8906888720686f3a01921ddf37716f
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2026-04-21T22:08:13.752Z">2026-04-21 22:08:13 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="99579">
                    <th scope="row">
                      Credits Manager<small>Polygon</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://polygonscan.com/address/0x8b3a40ca1b6f5cafc99d112a4d02e897d1fd8cc5"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://polygonscan.com/address/0x8b3a40ca1b6f5cafc99d112a4d02e897d1fd8cc5
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2026-04-21T22:08:13.752Z">2026-04-21 22:08:13 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="99580">
                    <th scope="row">
                      Coupon Manager<small>Polygon</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://polygonscan.com/address/0x655fdfa91d69ea49f4ce1a8f7f7e2622c8630813"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://polygonscan.com/address/0x655fdfa91d69ea49f4ce1a8f7f7e2622c8630813
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2026-04-21T22:08:13.752Z">2026-04-21 22:08:13 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="99581">
                    <th scope="row">
                      Marketplace V4<small>Ethereum</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://etherscan.io/address/0x1b67d0e31eeb6b52d8eeed71d3616c2f5b33b8e7"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://etherscan.io/address/0x1b67d0e31eeb6b52d8eeed71d3616c2f5b33b8e7
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2026-04-21T22:08:13.752Z">2026-04-21 22:08:13 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="99582">
                    <th scope="row">
                      Marketplace V4<small>Polygon</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://polygonscan.com/address/0xa40b1d129b8906888720686f3a01921ddf37716f"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://polygonscan.com/address/0xa40b1d129b8906888720686f3a01921ddf37716f
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2026-04-21T22:12:05.914Z">2026-04-21 22:12:05 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="99583">
                    <th scope="row">
                      Credits Manager<small>Polygon</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://polygonscan.com/address/0x8b3a40ca1b6f5cafc99d112a4d02e897d1fd8cc5"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://polygonscan.com/address/0x8b3a40ca1b6f5cafc99d112a4d02e897d1fd8cc5
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2026-04-21T22:12:05.914Z">2026-04-21 22:12:05 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="99584">
                    <th scope="row">
                      Coupon Manager<small>Polygon</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://polygonscan.com/address/0x655fdfa91d69ea49f4ce1a8f7f7e2622c8630813"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://polygonscan.com/address/0x655fdfa91d69ea49f4ce1a8f7f7e2622c8630813
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2026-04-21T22:12:05.914Z">2026-04-21 22:12:05 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="99585">
                    <th scope="row">
                      Marketplace V4<small>Ethereum</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://etherscan.io/address/0x1b67d0e31eeb6b52d8eeed71d3616c2f5b33b8e7"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://etherscan.io/address/0x1b67d0e31eeb6b52d8eeed71d3616c2f5b33b8e7
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2026-04-21T22:12:05.914Z">2026-04-21 22:12:05 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="marketplace-v5-mainnet">
                    <th scope="row">
                      Marketplace V5<small>Ethereum</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://etherscan.io/address/0x0f11d0d1671519683bd48abf3dbe779e300941cd"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://etherscan.io/address/0x0f11d0d1671519683bd48abf3dbe779e300941cd
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2026-12-30">2026-12-30 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="marketplace-v5-polygon">
                    <th scope="row">
                      Marketplace V5<small>Polygon</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://polygonscan.com/address/0xe38ef22abe871513555cba89adfe45ab4f548ada"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://polygonscan.com/address/0xe38ef22abe871513555cba89adfe45ab4f548ada
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2026-12-30">2026-12-30 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="coupon-manager-mainnet">
                    <th scope="row">
                      Coupon Manager<small>Ethereum</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://etherscan.io/address/0xf9180eed9fcd5f8b3921c1b8caeb771c10faeb26"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://etherscan.io/address/0xf9180eed9fcd5f8b3921c1b8caeb771c10faeb26
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2026-12-30">2026-12-30 UTC</time>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
            <h3 id="web-app-assets">Websites and applications — 21 entries</h3>
            <div
              className={styles.tableWrap}
              role="region"
              tabIndex={0}
              aria-label="Assets in scope table"
            >
              <table className={styles['scope-table']}>
                <caption>Websites and applications in scope</caption>
                <thead>
                  <tr>
                    <th scope="col">Asset</th>
                    <th scope="col">Address / URL</th>
                    <th scope="col">Added (UTC)</th>
                  </tr>
                </thead>
                <tbody>
                  <tr data-asset-id="6OQwJyl4g1pmyoeuBv29zv">
                    <th scope="row">
                      Main Web App<small>Website / application / API</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://decentraland.org/"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://decentraland.org/
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2022-06-17T06:58:36.441Z">2022-06-17 06:58:36 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="70bIhDH7FqpNTLIBzLItdR">
                    <th scope="row">
                      Market<small>Website / application / API</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://decentraland.org/marketplace"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://decentraland.org/marketplace
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2024-02-27T11:22:15.068Z">2024-02-27 11:22:15 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="6jrbZ8GzdCD1yKDWQqUNMg">
                    <th scope="row">
                      Builder<small>Website / application / API</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://decentraland.org/builder"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://decentraland.org/builder
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2024-02-27T11:22:30.703Z">2024-02-27 11:22:30 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="7wwuI7IjGp3Xnlows0jyui">
                    <th scope="row">
                      Client<small>Website / application / API</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://decentraland.org/play"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://decentraland.org/play
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2024-02-27T11:22:46.857Z">2024-02-27 11:22:46 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="4IY8my81qoClpn4wj90c5L">
                    <th scope="row">
                      DAO<small>Website / application / API</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://decentraland.org/governance"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://decentraland.org/governance
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2024-02-27T11:23:02.030Z">2024-02-27 11:23:02 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="4omH7Q2sVDpRiEkao0QJFT">
                    <th scope="row">
                      Account<small>Website / application / API</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://decentraland.org/account"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://decentraland.org/account
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2024-02-27T11:23:18.653Z">2024-02-27 11:23:18 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="78LrCznt9kKBgGXcrEspK">
                    <th scope="row">
                      Web/App &amp; API - Events<small>Website / application / API</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://decentraland.org/events"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://decentraland.org/events
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2024-02-27T11:23:51.048Z">2024-02-27 11:23:51 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="4BmyuU2zyqzdVsuI27Q9S3">
                    <th scope="row">
                      Web/App &amp; API - Rewards<small>Website / application / API</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://decentraland.org/rewards"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://decentraland.org/rewards
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2024-02-27T11:24:08.642Z">2024-02-27 11:24:08 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="7HQUdSLYjcjvga4IUggfaT">
                    <th scope="row">
                      Web/App &amp; API - Places<small>Website / application / API</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://decentraland.org/places"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://decentraland.org/places
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2024-02-27T11:24:25.851Z">2024-02-27 11:24:25 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="5DVmsHKct79fmfDXpg3Rj0">
                    <th scope="row">
                      Profile<small>Website / application / API</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://decentraland.org/profile"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://decentraland.org/profile
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2024-02-27T11:24:40.615Z">2024-02-27 11:24:40 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="5I8ZGiaS1M3AxTfWucHYFL">
                    <th scope="row">
                      Auth<small>Website / application / API</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://decentraland.org/auth"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://decentraland.org/auth
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2024-02-27T11:24:56.248Z">2024-02-27 11:24:56 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="6qBmoPLr9XJPlqBFciRblp">
                    <th scope="row">
                      API<small>Website / application / API</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://builder-api.decentraland.org"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://builder-api.decentraland.org
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2024-02-27T11:25:41.585Z">2024-02-27 11:25:41 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="cZyfLlJdEWRL88B5piCxI">
                    <th scope="row">
                      API<small>Website / application / API</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://worlds-content-server.decentraland.org/"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://worlds-content-server.decentraland.org/
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2024-02-27T11:25:57.451Z">2024-02-27 11:25:57 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="7jMp5SBOiUtvy6ej02vGfy">
                    <th scope="row">
                      API<small>Website / application / API</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://peer.decentraland.org/"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://peer.decentraland.org/
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2024-02-27T11:26:11.218Z">2024-02-27 11:26:11 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="SKnnHaGaKC7BYFJ3PaETe">
                    <th scope="row">
                      API<small>Website / application / API</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://signatures-api.decentraland.org"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://signatures-api.decentraland.org
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2024-02-27T11:26:36.832Z">2024-02-27 11:26:36 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="6FtnDNlPq76eYciXeB9Aqz">
                    <th scope="row">
                      API<small>Website / application / API</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://marketplace-api.decentraland.org"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://marketplace-api.decentraland.org
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2024-02-27T11:27:01.185Z">2024-02-27 11:27:01 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="4oTY9BoQTLKQDo9xWzij1Z">
                    <th scope="row">
                      API<small>Website / application / API</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://api.decentraland.org"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://api.decentraland.org
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2024-02-27T11:27:12.110Z">2024-02-27 11:27:12 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="7vAklE4VvujaSOOwPxf3v7">
                    <th scope="row">
                      API<small>Website / application / API</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://auth-api.decentraland.org"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://auth-api.decentraland.org
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2024-02-27T11:27:23.489Z">2024-02-27 11:27:23 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="2PsCPG8O4ypMvJ2QL4HhfM">
                    <th scope="row">
                      API<small>Website / application / API</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://realm-provider.decentraland.org/"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://realm-provider.decentraland.org/
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2024-02-27T11:27:53.943Z">2024-02-27 11:27:53 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="db_a3a8d214-d950-4477-81bc-0d72e76cbb7e">
                    <th scope="row">
                      social-service<small>Website / application / API</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://social-service-ea.decentraland.org"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://social-service-ea.decentraland.org
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2026-09-04T18:51:57.435Z">2026-09-04 18:51:57 UTC</time>
                    </td>
                  </tr>
                  <tr data-asset-id="db_e0870cb7-7634-44f0-93eb-b6b98f75f245">
                    <th scope="row">
                      rpc-social-service<small>Website / application / API</small>
                    </th>
                    <td data-label="Address / URL">
                      <a
                        className={styles.link}
                        href="https://rpc-social-service-ea.decentraland.org"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        https://rpc-social-service-ea.decentraland.org
                      </a>
                    </td>
                    <td data-label="Added (UTC)">
                      <time dateTime="2026-09-04T18:52:17.985Z">2026-09-04 18:52:17 UTC</time>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </section>
          <section id="severity" aria-labelledby="severity-heading">
            <h2 id="severity-heading">Severity and impacts in scope</h2>
            <p className={styles['notice']}>
              Severity is determined by the demonstrated impact on a listed asset. The 13 qualifying
              impacts below are reproduced from the saved program. A bug name alone does not
              determine its severity.
            </p>
            <p className={styles['notice']}>
              Contract Critical impacts are combined with High. The current program configuration
              lists no Low or Informational impacts or rewards. Older legacy reward fields are not
              used as current tiers.
            </p>
            <div
              className={[styles['severity-panel'], styles['critical']].join(' ')}
              id="severity-critical"
            >
              <h3>Critical</h3>
              <div className={styles['prose']}>
                <p>
                  <strong>Smart contracts:</strong> Critical and High impacts are combined under
                  High; no separate Critical contract tier is configured.
                </p>
                <h4>Websites and applications</h4>
                <p className={styles['tier-reward']}>Reward: $1,000–$3,000.</p>
                <ul>
                  <li data-impact-id="2895">
                    Retrieve sensitive data/files from a running server such as /etc/shadow,
                    database passwords, and blockchain keys (this does not include non-sensitive
                    environment variables, open source code, or usernames)
                  </li>
                  <li data-impact-id="2896">
                    Taking state-modifying authenticated actions (with or without blockchain state
                    interaction) on behalf of other users without any interaction by that user, such
                    as, changing registration information, commenting, voting, making trades,
                    withdrawals, etc.
                  </li>
                  <li data-impact-id="2897">
                    Performing malicious interactions with an already-connected wallet such as
                    modifying transaction arguments or parameters, substituting contract addresses,
                    submitting malicious transactions, stealing funds or assets.
                  </li>
                </ul>
              </div>
            </div>
            <div
              className={[styles['severity-panel'], styles['high']].join(' ')}
              id="severity-high"
            >
              <h3>High</h3>
              <div className={styles['prose']}>
                <h4>Smart contracts</h4>
                <p className={styles['tier-reward']}>
                  Reward: $5,000–$250,000 in the saved reward table.
                </p>
                <ul>
                  <li data-impact-id="2880">
                    Direct theft of any user funds, whether at-rest or in-motion, other than
                    unclaimed yield
                  </li>
                  <li data-impact-id="2881">Transaction &amp; meta transactions replay attacks</li>
                  <li data-impact-id="2882">
                    Undesired destruction or burning of assets: wearables
                  </li>
                  <li data-impact-id="2883">Minting assets from unauthorized addresses</li>
                </ul>
                <h4>Websites and applications</h4>
                <p className={styles['tier-reward']}>Reward: $500–$1,000.</p>
                <ul>
                  <li data-impact-id="2884">
                    Improperly disclosing confidential user information such as email address, phone
                    number, physical address, etc. bypassing system securities and it is not public.
                  </li>
                  <li data-impact-id="2885">Subdomain takeover of decentraland.org.</li>
                  <li data-impact-id="2886">
                    Retrieving sensitive user information, like user’s credentials.
                  </li>
                  <li data-impact-id="2888">
                    Escape sandbox attack from scenes (injection of HTML or code injections in main
                    thread from deployed scene code)
                  </li>
                </ul>
              </div>
            </div>
            <div
              className={[styles['severity-panel'], styles['medium']].join(' ')}
              id="severity-medium"
            >
              <h3>Medium</h3>
              <div className={styles['prose']}>
                <h4>Smart contracts</h4>
                <p className={styles['tier-reward']}>Reward: $1,000–$5,000.</p>
                <ul>
                  <li data-impact-id="2890">Controlled loss of user assets</li>
                </ul>
                <h4>Websites and applications</h4>
                <p className={styles['tier-reward']}>Reward: $100–$500.</p>
                <ul>
                  <li data-impact-id="6316">
                    Changing sensitive details of other users (including modifying browser
                    localStorage) without already-connected wallet interaction and with up to one
                    click of user interaction, such as email or password of the victim, etc.
                  </li>
                </ul>
              </div>
            </div>
            <div className={[styles['severity-panel'], styles['low']].join(' ')} id="severity-low">
              <h3>Low</h3>
              <div className={styles['prose']}>
                <p>
                  No Low impacts or current Low rewards are listed for smart contracts or
                  websites/applications. Minor findings are not automatically eligible:
                  best-practice-only issues, feature requests and other exclusions are listed in{' '}
                  <a className={styles.link} href="#out-of-scope">
                    Out of scope
                  </a>
                  .
                </p>
                <p>Informational findings likewise have no configured impact list or reward.</p>
              </div>
            </div>
            <div className={[styles['plain-panel'], styles['prose']].join(' ')}>
              <p>
                <strong>Reward discrepancy in the saved source:</strong> the High contract table
                gives $5,000–$250,000, while the reward narrative gives 0.1% of economic damage, a
                USD 500,000 cap and a USD 20,000 minimum. Both are retained in this reference; the
                source does not reconcile them.
              </p>
            </div>
          </section>
          <section id="out-of-scope" aria-labelledby="out-of-scope-heading">
            <h2 id="out-of-scope-heading">Out of scope</h2>
            <p className={styles['notice']}>
              The exclusions below apply even when an asset appears in the scope tables. A listed
              asset does not make every possible finding eligible.
            </p>
            <div
              className={[styles['plain-panel'], styles['prose']].join(' ')}
              id="program-exclusions"
            >
              <h3>Program-specific exclusions</h3>
              <ul>
                <li>Best practice critiques</li>
                <li>
                  Frontrunning, including backrunning and sandwich attacks that may not lead to user
                  funds or assets
                </li>
                <li>
                  Bugs in dependencies (unless they lead to equivalently direct attacks on Wormhole)
                </li>
                <li>Any secret data checked into the repository. Such as API/AUTH tokens</li>
                <li>Attacks requiring privileged access from within the organization</li>
                <li>Crashes in play.decentraland.org or scene preview</li>
                <li>Software defects in deployed scenes in play.decentraland.org</li>
                <li>Issues related to scene code itself</li>
                <li>
                  Scenes deployed by users using malicious code that requires users to download or
                  interact with it
                </li>
                <li>
                  Any vulnerability that requires the user to input commands in the browser console
                </li>
              </ul>
              <p className={styles['source-note']}>
                The dependency exclusion names “Wormhole” in the saved source. That wording is
                retained as written; this reference does not expand the exception to other
                dependencies.
              </p>
            </div>
            <div
              className={[styles['plain-panel'], styles['prose']].join(' ')}
              id="general-exclusions"
            >
              <h3>General exclusions</h3>
              <ul>
                <li>
                  Impacts requiring attacks that the reporter has already exploited themselves,
                  leading to damage
                </li>
                <li>Impacts caused by attacks requiring access to leaked keys/credentials</li>
                <li>
                  Impacts caused by attacks requiring access to privileged addresses (including, but
                  not limited to: governance and strategist contracts) without additional
                  modifications to the privileges attributed
                </li>
                <li>
                  Impacts relying on attacks involving the depegging of an external stablecoin where
                  the attacker does not directly cause the depegging due to a bug in code
                </li>
                <li>
                  Mentions of secrets, access tokens, API keys, private keys, etc. in Github will be
                  considered out of scope without proof that they are in-use in production
                </li>
                <li>Best practice recommendations</li>
                <li>Feature requests</li>
                <li>
                  Impacts on test files and configuration files unless stated otherwise in the bug
                  bounty program
                </li>
                <li>
                  Impacts requiring phishing or other social engineering attacks against project's
                  employees and/or customers
                </li>
              </ul>
            </div>
            <div
              className={[styles['plain-panel'], styles['prose']].join(' ')}
              id="contract-exclusions"
            >
              <h3>Smart contract and blockchain exclusions</h3>
              <ul>
                <li>
                  Incorrect data supplied by third party oracles
                  <ul>
                    <li>Not to exclude oracle manipulation/flash loan attacks</li>
                  </ul>
                </li>
                <li>Impacts requiring basic economic and governance attacks (e.g. 51% attack)</li>
                <li>Lack of liquidity impacts</li>
                <li>Impacts from Sybil attacks</li>
                <li>Impacts involving centralization risks</li>
              </ul>
            </div>
            <div className={[styles['plain-panel'], styles['prose']].join(' ')} id="web-exclusions">
              <h3>Website and application exclusions</h3>
              <ul>
                <li>Theoretical impacts without any proof or demonstration</li>
                <li>Impacts involving attacks requiring physical access to the victim device</li>
                <li>
                  Impacts involving attacks requiring access to the local network of the victim
                </li>
                <li>
                  Reflected plain text injection (e.g. url parameters, path, etc.)
                  <ul>
                    <li>
                      This does not exclude reflected HTML injection with or without JavaScript
                    </li>
                    <li>This does not exclude persistent plain text injection</li>
                  </ul>
                </li>
                <li>Any impacts involving self-XSS</li>
                <li>Captcha bypass using OCR without impact demonstration</li>
                <li>CSRF with no state modifying security impact (e.g. logout CSRF)</li>
                <li>
                  Impacts related to missing HTTP Security Headers (such as X-FRAME-OPTIONS) or
                  cookie security flags (such as “httponly”) without demonstration of impact
                </li>
                <li>
                  Server-side non-confidential information disclosure, such as IPs, server names,
                  and most stack traces
                </li>
                <li>
                  Impacts causing only the enumeration or confirmation of the existence of users or
                  tenants
                </li>
                <li>
                  Impacts caused by vulnerabilities requiring un-prompted, in-app user actions that
                  are not part of the normal app workflows
                </li>
                <li>Lack of SSL/TLS best practices</li>
                <li>Impacts that only require DDoS</li>
                <li>UX and UI impacts that do not materially disrupt use of the platform</li>
                <li>Impacts primarily caused by browser/plugin defects</li>
                <li>Leakage of non sensitive API keys (e.g. Etherscan, Infura, Alchemy, etc.)</li>
                <li>
                  Any vulnerability exploit requiring browser bugs for exploitation (e.g. CSP
                  bypass)
                </li>
                <li>SPF/DMARC misconfigured records)</li>
                <li>Missing HTTP Headers without demonstrated impact</li>
                <li>Automated scanner reports without demonstrated impact</li>
                <li>UI/UX best practice recommendations</li>
                <li>Non-future-proof NFT rendering</li>
              </ul>
            </div>
            <div
              className={[styles['plain-panel'], styles['prose']].join(' ')}
              id="known-exclusions"
            >
              <h3>Known issues excluded from rewards</h3>
              <ul>
                <li>
                  Estate: the{' '}
                  <a
                    className={styles.link}
                    href="https://github.com/decentraland/land/blob/master/contracts/estate/EstateRegistry.sol#L317"
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    getFingerprint
                  </a>{' '}
                  function running out of gas for Estates bigger than 4000 LANDs.
                </li>
                <li>Collections: missing ERC165 interface registration.</li>
                <li>
                  All vulnerabilities marked in the{' '}
                  <a
                    className={styles.link}
                    href="https://github.com/decentraland/smart-contract-audits"
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    smart-contract-audits repository
                  </a>
                  .
                </li>
              </ul>
            </div>
          </section>
          <section id="eligibility" aria-labelledby="eligibility-heading">
            <h2 id="eligibility-heading">Researcher eligibility</h2>
            <div className={[styles['plain-panel'], styles['prose']].join(' ')}>
              <ul>
                <li data-eligibility-rule="0">
                  Bug reports from compensated team members of any Decentraland core units will not
                  be eligible for a reward.
                </li>
                <li data-eligibility-rule="1">
                  All team members of the audit companies Decentraland works with, and its
                  third-party suppliers, including the original program platform and its
                  subsidiaries, are not eligible for a reward.
                </li>
                <li data-eligibility-rule="2">
                  Bug reports from team members and third-party suppliers of businesses and
                  organizations that are not a Decentraland Core Unit but have assets considered as
                  critical infrastructure covered under the bug bounty program are also not eligible
                  for the bug bounty program.
                </li>
                <li data-eligibility-rule="3">
                  Employees and team members of Decentraland third-party suppliers "to core units"
                  that operate in a technical capacity will also not be eligible for a reward if the
                  bug is related to the work assigned or if the bug reporter is leveraging
                  privileged information coming from the agreed services.
                </li>
              </ul>
              <p>
                Identity verification and an executable proof of concept are required for eligible
                rewards. See{' '}
                <a className={styles.link} href="#kyc">
                  Identity verification
                </a>
                ,{' '}
                <a className={styles.link} href="#proof-of-concept">
                  Proof of concept
                </a>{' '}
                and{' '}
                <a className={styles.link} href="#rewards">
                  Rewards
                </a>{' '}
                for the saved requirements.
              </p>
            </div>
          </section>
          <section id="overview" aria-labelledby="overview-heading">
            <h2 id="overview-heading">Program Overview</h2>
            <div className={[styles['plain-panel'], styles['prose']].join(' ')}>
              <p>
                <a
                  className={styles.link}
                  href="https://decentraland.org/"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Decentraland
                </a>{' '}
                is a decentralized virtual social platform powered by the Ethereum blockchain.
                Within the Decentraland platform, users can create, experience, and monetize content
                and applications. Decentraland is built, governed, and owned by its users. Through
                the decentralized autonomous organization (DAO) users can submit proposals for
                owners of MANA and LAND to vote on.
              </p>
              <p>
                For more information about Decentraland, please visit{' '}
                <a
                  className={styles.link}
                  href="https://decentraland.org/"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  https://decentraland.org/
                </a>
                .
              </p>
            </div>
          </section>
          <section id="kyc" aria-labelledby="kyc-heading">
            <h2 id="kyc-heading">KYC required</h2>
            <div className={[styles['plain-panel'], styles['prose']].join(' ')}>
              <p>
                Identity verification is required for payout processing. The saved program requires
                a name, mailing address and identification document, collected by the Decentraland
                team.
              </p>
            </div>
          </section>
          <section id="proof-of-concept" aria-labelledby="proof-of-concept-heading">
            <h2 id="proof-of-concept-heading">Proof of Concept</h2>
            <div className={[styles['plain-panel'], styles['prose']].join(' ')}>
              <p>
                Proof of concept is required for all severities. Web/app reports must demonstrate an
                end effect on an in-scope asset. Smart contract reports require executable
                proof-of-concept code and a suggested fix; explanations and statements alone are not
                accepted.
              </p>
            </div>
          </section>
          <section id="publication" aria-labelledby="publication-heading">
            <h2 id="publication-heading">Responsible Publication</h2>
            <div className={[styles['plain-panel'], styles['prose']].join(' ')}>
              <p>Category 3: Approval Required</p>
            </div>
          </section>
          <section id="prohibited-activities" aria-labelledby="prohibited-activities-heading">
            <h2 id="prohibited-activities-heading">Prohibited Activities</h2>
            <div className={[styles['plain-panel'], styles['prose']].join(' ')}>
              <p>
                <b>Default prohibited activities</b>
              </p>
              <ul>
                <li>
                  Any testing on mainnet or public testnet deployed code; all testing should be done
                  on local-forks of either public testnet or mainnet
                </li>
                <li>Any testing with pricing oracles or third-party smart contracts</li>
                <li>
                  Attempting phishing or other social engineering attacks against our employees
                  and/or customers
                </li>
                <li>
                  Any testing with third-party systems and applications (e.g. browser extensions) as
                  well as websites (e.g. SSO providers, advertising networks)
                </li>
                <li>Any denial of service attacks that are executed against project assets</li>
                <li>Automated testing of services that generates significant amounts of traffic</li>
                <li>Public disclosure of an unpatched vulnerability in an embargoed bounty</li>
              </ul>
            </div>
          </section>
          <section id="feasibility" aria-labelledby="feasibility-heading">
            <h2 id="feasibility-heading">Feasibility Limitations</h2>
            <div className={[styles['plain-panel'], styles['prose']].join(' ')}>
              <p>
                The project may be receiving reports that are valid (the bug and attack vector are
                real) and cite assets and impacts that are in scope, but there may be obstacles or
                barriers to executing the attack in the real world. In other words, there is a
                question about how feasible the attack really is. Conversely, there may also be
                mitigation measures that projects can take to prevent the impact of the bug, which
                are not feasible or would require unconventional action and hence, should not be
                used as reasons for downgrading a bug's severity.
              </p>
              <p>
                The saved program lists the following feasibility considerations for reviewing a bug
                report:
              </p>
              <ul>
                <li>Chain Rollbacks</li>
                <li>Pre-Impact Bug Monitoring</li>
                <li>Attack Investment Amount</li>
                <li>Attacks With A Financial Risk To The Attacker</li>
                <li>When Is An Impactful Attack Downgraded To Griefing?</li>
              </ul>
            </div>
          </section>
          <section id="resources" aria-labelledby="resources-heading">
            <h2 id="resources-heading">Resources</h2>
            <div className={[styles['plain-panel'], styles['prose']].join(' ')}>
              <ul>
                <li>
                  <a
                    className={styles.link}
                    href="https://decentraland.org/"
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    Decentraland website ↗
                  </a>
                </li>
                <li>
                  <a
                    className={styles.link}
                    href="https://github.com/decentraland"
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    Decentraland codebases ↗
                  </a>
                </li>
                <li>
                  <a
                    className={styles.link}
                    href="https://github.com/decentraland/smart-contract-audits"
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    Smart contract audits ↗
                  </a>
                </li>
              </ul>
            </div>
          </section>
          <section id="reporting" aria-labelledby="reporting-heading">
            <h2 id="reporting-heading">Reporting guidance</h2>
            <div className={[styles['plain-panel'], styles['prose']].join(' ')}>
              <p>
                Send an email to{' '}
                <a className={styles.link} href="mailto:security@decentraland.org">
                  security@decentraland.org
                </a>{' '}
                with:
              </p>
              <ul>
                <li>Assets in Scope</li>
                <li>Severity</li>
                <li>POC</li>
              </ul>
              <p>Please provide as much information as you can to streamline the process.</p>
            </div>
          </section>
        </div>
        <aside aria-label="Program quick links">
          <div className={styles['aside-inner']}>
            <a className={styles['asset-box']} href="#scope">
              <div>
                <small>Total Assets in Scope</small>
                <strong>81</strong>
              </div>
              <span aria-hidden="true">↗</span>
            </a>
            <nav className={styles['toc']} aria-label="On this page">
              <p>On this page</p>
              <a className={styles.link} href="#rewards">
                Rewards
              </a>
              <a className={styles.link} href="#scope">
                Assets in scope
              </a>
              <a className={styles.link} href="#severity">
                Severity and impacts
              </a>
              <a className={styles.link} href="#out-of-scope">
                Out of scope
              </a>
              <a className={styles.link} href="#eligibility">
                Researcher eligibility
              </a>
              <a className={styles.link} href="#overview">
                Program overview
              </a>
              <a className={styles.link} href="#kyc">
                Identity verification
              </a>
              <a className={styles.link} href="#proof-of-concept">
                Proof of concept
              </a>
              <a className={styles.link} href="#publication">
                Responsible publication
              </a>
              <a className={styles.link} href="#prohibited-activities">
                Prohibited activities
              </a>
              <a className={styles.link} href="#feasibility">
                Feasibility limitations
              </a>
              <a className={styles.link} href="#resources">
                Resources
              </a>
              <a className={styles.link} href="#reporting">
                Reporting guidance
              </a>
            </nav>
          </div>
        </aside>
      </div>
    </main>
  )
}
