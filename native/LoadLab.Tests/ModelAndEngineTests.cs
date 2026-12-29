using LoadLab.Core;
using Xunit;

namespace LoadLab.Tests;

public class ModelAndEngineTests
{
    [Fact]
    public void Validate_EnforcesClosedBoundsAndRules()
    {
        Assert.Equal(RunConfig.Defaults, RunConfig.Validate(RunConfig.Defaults));
        Assert.Throws<ArgumentException>(() => RunConfig.Validate(RunConfig.Defaults with { Users = 0 }));
        Assert.Throws<ArgumentException>(() => RunConfig.Validate(RunConfig.Defaults with { Users = 13 }));
        Assert.Throws<ArgumentException>(() => RunConfig.Validate(RunConfig.Defaults with { Duration = 61 }));
        Assert.Throws<ArgumentException>(() => RunConfig.Validate(RunConfig.Defaults with { Target = "https://evil.example" }));
        Assert.Throws<ArgumentException>(() => RunConfig.Validate(RunConfig.Defaults with { Target = "app", Method = "POST", Browse = false }));
        Assert.Throws<ArgumentException>(() => RunConfig.Validate(RunConfig.Defaults with { Method = "POST", Browse = true }));
    }

    [Fact]
    public void UsersAt_ProducesDeterministicBoundedValues()
    {
        foreach (var pattern in new[] { "steady", "ramp", "burst", "random" })
        {
            var cfg = RunConfig.Defaults with { Pattern = pattern, Users = 12 };
            var vals = Enumerable.Range(0, 100).Select(i => RunConfig.UsersAt(cfg, i / 100.0)).ToList();
            Assert.All(vals, v => Assert.InRange(v, 1, 12));
            Assert.Equal(pattern == "steady", vals.Distinct().Count() == 1);
            Assert.Equal(12, vals.Max());
        }
    }

    [Fact]
    public void Summarize_ReconcilesCountsRanksAndCancellations()
    {
        var samples = new List<SampleRecord>
        {
            new(1, "/", false, 10, 200, 5, 1),
            new(2, "/", false, 20, 204, 5, 2),
            new(3, "/", false, 30, 404, 5, 3),
            new(4, "/", false, 40, 503, 5, 4),
            new(5, "/", false, 50, "timeout", 5, 5),
            new(6, "/", false, 60, "network", 5, 6),
            new(7, "/", false, 70, "cancelled", 5, 7)
        };
        var m = MetricsCalculator.Summarize(samples, 2000, RunConfig.Defaults);
        Assert.Equal(6, m.Total);
        Assert.Equal(2, m.Ok);
        Assert.Equal(4, m.Failed);
        Assert.Equal(1, m.Cancelled);
        Assert.Equal(30, m.Bytes);
        Assert.Equal(3, m.P50);
        Assert.Equal(6, m.P95);
        Assert.Equal(6, m.P99);
        Assert.False(m.Pass);
    }

    [Fact]
    public async Task WorkloadEngine_RunsFixturePauseResumeStopAndTimeoutFloor()
    {
        await using var engine = await WorkloadEngine.CreateAsync();
        var slow = engine.Start(RunConfig.Defaults with { Target = "slow", Users = 1, Duration = 3, Think = 100, Browse = false });
        Assert.Throws<InvalidOperationException>(() => engine.Start(RunConfig.Defaults));
        await Task.Delay(120);
        await engine.ControlAsync(slow.Id, "pause");
        var held = engine.Snapshot()!.Elapsed;
        await Task.Delay(100);
        Assert.Equal(held, engine.Snapshot()!.Elapsed);
        await engine.ControlAsync(slow.Id, "resume");
        await engine.ControlAsync(slow.Id, "stop");
        var done = engine.Snapshot()!;
        Assert.Equal("stopped", done.State);
        Assert.Equal(0, done.Pending);
        Assert.Null(done.Metrics.Pass);

        // Run a real 2-second storefront workload
        var run = engine.Start(RunConfig.Defaults with { Target = "store", Pattern = "steady", Users = 4, Duration = 2, Think = 100, Assets = true });
        for (var i = 0; i < 60; i++)
        {
            await Task.Delay(100);
            if (engine.Snapshot()!.State == "completed") break;
        }
        var final = engine.Snapshot()!;
        Assert.Equal("completed", final.State);
        Assert.True(final.Metrics.Ok > 0);
        Assert.Equal(0, final.Metrics.Failed);
        Assert.True(final.Metrics.Assets > 0);
        Assert.True(final.Metrics.Pass);
    }
}
