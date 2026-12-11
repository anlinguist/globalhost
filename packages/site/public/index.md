# globalhost is localhost, moved to the cloud.

globalhost is a software factory. AI agents plan, build and preview changes to your software in the cloud, and every change gets its own address on the web instead of a port on your laptop. You give the direction and approve what ships.

- Then: `http://localhost:3000`
- Now: `https://shop-web-pr-12.globalhost.ai`

## What is globalhost?

globalhost is a place to build software without a local development environment. You describe a change, AI agents write it in a cloud sandbox, and the result runs at a private preview address such as `shop-web-pr-12.globalhost.ai`. You open that link on any device, decide whether it is right, and ship it.

The work that used to happen on `localhost`, which is writing code, running it and looking at the result, happens on globalhost instead. Your laptop can stay closed.

## How is globalhost different from localhost?

localhost runs your software on your own machine, where only you can see it. globalhost runs each change in the cloud, at an address you can open anywhere and share with someone else.

| | localhost | globalhost |
|---|---|---|
| Where the code runs | Your laptop | A cloud sandbox for each task |
| Its address | `localhost:3000` | `shop-web-pr-12.globalhost.ai` |
| Who can open it | You, on that one machine | You on any device, and guests you invite |
| Who writes the code | You | AI agents, to your direction |
| How you review a change | Pull the branch, install, run it | Open a link |
| When work happens | While your laptop is open | Any time, including overnight |
| What reaches production | Whatever you push | Only what is reviewed and merged |

## How does globalhost work?

Every change follows the same six steps, and you can stop or steer it at any of them.

1. **You describe what you want.** Tell Ghost in plain language, or open a GitHub issue.
2. **An agent writes a plan.** You read it, then approve it or send it back with a comment.
3. **An agent builds it.** It works in its own cloud sandbox and its output becomes a pull request.
4. **The change gets a preview address.** It runs at its own URL under globalhost.ai, behind your sign-in.
5. **A second agent reviews it.** The agent that wrote the code never approves its own work.
6. **You ship it.** You open the preview, and confirm with a passkey. Merging is the only path to production.

## Who is Ghost?

Ghost is the agent you talk to. From your phone or your laptop you tell Ghost what you want built, and it files the idea, shows you the plan, links the preview when it is ready and asks before anything ships. The name comes from the product: g, for global, and host.

## Why is development moving off localhost?

Local development assumed that a person writes the code, on one machine, and is the only one who needs to see it run. That is changing. More code is written by AI agents, and agents work in cloud sandboxes, several at a time, whether or not your laptop is open.

Once the code is written somewhere else, the useful thing to hand back is a running copy of the change, at a link. A link opens on a phone, can be shown to a colleague or a customer, and stays up while you are away. A port on localhost does none of that. globalhost is built for that way of working.

## Questions about globalhost

### What does the name globalhost mean?

localhost is the name every computer uses for itself, and for decades it is where software has been built: on your own machine, visible only to you. globalhost is the same development loop moved to the cloud, where each change runs at an address you can open from any device and share with the people you choose.

### Is globalhost a web hosting company?

No. globalhost.ai does not sell web hosting, domains or servers, and it is not affiliated with hosting providers that use the name Globalhost. It is a software factory: it builds and previews software, and the finished software runs on your own cloud accounts and domains.

### Does globalhost replace my production hosting?

No. Previews run on globalhost.ai addresses, and production stays where it already is, on each product's own domain and cloud project. A change reaches production only when its pull request is merged, which starts that product's normal release.

### Who can see a preview?

Only you, by default. Every preview sits behind a sign-in. You can share a preview with a guest by email address, and the share ends when the work is merged or closed, or after 30 days at most.

### Can the AI agents deploy to production?

No. The agents hold no write credentials. Trusted code turns an agent's work into a pull request after policy checks, and a separate agent reviews it. Nothing reaches production except through a merge, and by default every merge waits for your approval.

### Which AI models does globalhost use?

The agents run on Anthropic's Claude models. Each task runs in its own cloud sandbox with limited network access.

### How do I control globalhost?

Through Ghost, or through GitHub. GitHub is the control plane: issues are the queue, labels are the state, comments are how you steer, and pull requests are the output. Anything you can do in the Ghost app you can also do in GitHub directly.

### Is globalhost available to use?

Not publicly yet. globalhost is in active development, and it already builds and ships real products for its author. The source code is public on GitHub. To follow the project, ask about using it, or talk about the name, use the contact form on this page.

## Contact

Questions about globalhost, the project or the name are welcome: use the contact form at https://globalhost.ai/#contact. The source is at https://github.com/anlinguist/globalhost.
