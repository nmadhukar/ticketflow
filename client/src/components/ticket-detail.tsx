import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Separator } from "@/components/ui/separator";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Progress } from "@/components/ui/progress";
import { useToast } from "@/hooks/use-toast";
import { format } from "date-fns";
import {
  Brain,
  MessageSquare,
  Clock,
  CheckCircle,
  XCircle,
  Tag,
  Send,
  Sparkles,
  FileText,
  AlertTriangle,
  FileIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { AiResponseFeedback } from "@/components/ai-response-feedback";
import { useAuth } from "@/hooks/useAuth";
import { Spinner } from "@/components/ui/spinner";
import { CommentItem } from "@/components/comments/comment-item";
import { describeHistoryItem, type TicketHistoryItem } from "@/lib/ticketHistory";
import NextBestActionCard from "@/components/ticket-next-best-action";
import TicketSlaBadge from "@/components/ticket-sla-badge";
import TicketLedgerCard from "@/components/ticket-ledger-card";

interface TicketDetailProps {
  ticketId: number;
  onClose?: () => void;
}

export default function TicketDetail({ ticketId, onClose }: TicketDetailProps) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [comment, setComment] = useState("");
  const { user } = useAuth() as any;
  const role = user?.role as string | undefined;

  // Fetch ticket details
  const { data: ticket, isLoading: ticketLoading, error: ticketError, refetch: refetchTicket } = useQuery<any>({
    queryKey: [`/api/tasks/${ticketId}`],
  });

  // Fetch ticket comments
  const { data: comments, isLoading: commentsLoading, error: commentsError, refetch: refetchComments } = useQuery<any[]>({
    queryKey: [`/api/tasks/${ticketId}/comments`],
  });

  // Fetch AI response if available
  const { data: aiResponse } = useQuery<any>({
    queryKey: [`/api/tasks/${ticketId}/auto-response`],
  });

  // Fetch ticket history
  const { data: history } = useQuery<TicketHistoryItem[]>({
    queryKey: [`/api/tasks/${ticketId}/history`],
  });

  // Fetch ticket attachments
  const {
    data: attachments,
    isLoading: attachmentsLoading,
    error: attachmentsError,
    refetch: refetchAttachments,
  } = useQuery<any[]>({
    queryKey: [`/api/tasks/${ticketId}/attachments`],
    retry: false,
    enabled: !!ticketId,
    refetchOnMount: "always",
  });

  // Add comment mutation
  const addComment = useMutation({
    mutationFn: async (content: string) => {
      const res = await apiRequest("POST", `/api/tasks/${ticketId}/comments`, {
        content,
      });
      return res.json();
    },
    onSuccess: (_, submittedComment) => {
      queryClient.invalidateQueries({
        queryKey: [`/api/tasks/${ticketId}/comments`],
      });
      setComment((draft) => draft === submittedComment ? "" : draft);
      toast({
        title: "Comment added",
        description: "Your comment has been added successfully.",
      });
    },
    onError: (error: Error) => {
      toast({
        title: "Failed to add comment",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  // Update AI response effectiveness
  const _updateAIEffectiveness = useMutation({
    mutationFn: async (wasHelpful: boolean) => {
      const res = await apiRequest(
        "POST",
        `/api/tasks/${ticketId}/auto-response/feedback`,
        { wasHelpful }
      );
      return res.json();
    },
    onSuccess: (_, wasHelpful) => {
      toast({
        title: "Feedback received",
        description: `Thank you for letting us know the AI response was ${
          wasHelpful ? "helpful" : "not helpful"
        }.`,
      });
    },
  });

  // "Was this solved?" — the customer's answer decides a resolved ticket. Confirming closes it;
  // saying it is not fixed sends it back to the team (server/services/tickets/customerConfirmation.ts).
  const confirmResolution = useMutation({
    mutationFn: async (solved: boolean) => {
      const res = await apiRequest(
        "POST",
        `/api/tasks/${ticketId}/${solved ? "confirm-resolution" : "not-resolved"}`
      );
      return res.json();
    },
    onSuccess: (_, solved) => {
      void refetchTicket();
      void refetchComments();
      toast({
        title: solved ? "Ticket closed" : "Sent back to the team",
        description: solved
          ? "Thanks for confirming. This ticket is now closed."
          : "We let the team know it is not fixed yet.",
      });
    },
    onError: (error: Error) => {
      toast({
        title: "Could not update the ticket",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  // Apply AI response
  const applyAIResponse = useMutation({
    mutationFn: async () => {
      const res = await apiRequest(
        "POST",
        `/api/tasks/${ticketId}/auto-response/apply`
      );
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: [`/api/tasks/${ticketId}/comments`],
      });
      queryClient.invalidateQueries({
        queryKey: [`/api/tasks/${ticketId}/auto-response`],
      });
      toast({
        title: "AI response applied",
        description: "The AI-generated response has been added to the ticket.",
      });
    },
    onError: (error: Error) => {
      toast({
        title: "Failed to apply response",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  // Attachment mutations
  const addAttachmentMutation = useMutation({
    mutationFn: async (formData: FormData) => {
      const res = await apiRequest(
        "POST",
        `/api/tasks/${ticketId}/attachments`,
        formData
      );
      return res.json();
    },
    onSuccess: () => {
      toast({ title: "Success", description: "File attached" });
      queryClient.invalidateQueries({
        queryKey: [`/api/tasks/${ticketId}/attachments`],
      });
    },
    onError: (error: any) => {
      // Check for S3 configuration error
      let errorMessage = error?.message || "Please try again";

      // Check if error data contains S3 configuration error
      if (error?.data?.error === "S3_CONFIGURATION_REQUIRED") {
        errorMessage = error.data.message;
      } else if (
        error?.message?.includes("S3_CONFIGURATION_REQUIRED") ||
        error?.message?.includes("File storage is not available")
      ) {
        errorMessage =
          role === "admin"
            ? "File storage is not configured. Please configure AWS S3 credentials in environment variables."
            : "File storage is not available. Please contact your administrator to configure file storage.";
      }

      toast({
        title: "Failed to attach file",
        description: errorMessage,
        variant: "destructive",
      });
    },
  });

  const deleteAttachmentMutation = useMutation({
    mutationFn: async (attachmentId: number) => {
      return await apiRequest("DELETE", `/api/attachments/${attachmentId}`);
    },
    onSuccess: () => {
      toast({ title: "Success", description: "Attachment deleted" });
      queryClient.invalidateQueries({
        queryKey: [`/api/tasks/${ticketId}/attachments`],
      });
    },
    onError: (error: any) => {
      toast({
        title: "Failed to delete attachment",
        description: error?.message || "Please try again",
        variant: "destructive",
      });
    },
  });

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    // Create FormData for multipart file upload
    const formData = new FormData();
    formData.append("file", file);

    addAttachmentMutation.mutate(formData);
    e.target.value = "";
  };

  // GET and attachment POST use the same server-side ticket-access rule.
  const canUploadAttachment = !!ticket && !ticketError && !!user;

  const canDeleteAttachment = role === "admin" || role === "manager";

  const handleDownloadAttachment = async (
    fileUrl: string,
    fileName: string,
    attachmentId: number
  ) => {
    try {
      // Use the download endpoint which handles presigned URL generation server-side
      const downloadUrl = `/api/attachments/${attachmentId}/download`;

      // Fetch the file as a blob from our server endpoint
      const response = await fetch(downloadUrl, {
        credentials: "include",
        method: "GET",
      });

      if (!response.ok) {
        const errorText = await response.text();
        console.error(
          `Download failed: ${response.status} ${response.statusText}`,
          errorText
        );
        throw new Error(`Failed to download file: ${response.statusText}`);
      }

      const blob = await response.blob();

      // Create a blob URL and trigger download
      const blobUrl = window.URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = blobUrl;
      link.download = fileName;
      link.style.display = "none";

      // Append to body, click, and clean up
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);

      // Revoke the blob URL to free up memory
      window.URL.revokeObjectURL(blobUrl);
    } catch (error) {
      console.error("Error downloading file:", error);
      toast({
        title: "Download failed",
        description:
          error instanceof Error
            ? error.message
            : "Failed to download the file. Please try again.",
        variant: "destructive",
      });
    }
  };

  const handleSubmitComment = (e: React.FormEvent) => {
    e.preventDefault();
    if (!comment.trim() || addComment.isPending) return;
    addComment.mutate(comment);
  };

  const getStatusColor = (status: string) => {
    switch (status) {
      case "open":
        return "status-badge-open";
      case "in_progress":
        return "status-badge-in-progress";
      case "resolved":
        return "status-badge-resolved";
      case "closed":
        return "status-badge-closed";
      case "on_hold":
        return "status-badge-on-hold";
      default:
        return "bg-muted text-muted-foreground";
    }
  };

  const getPriorityColor = (priority: string) => {
    switch (priority) {
      case "urgent":
        return "bg-destructive text-destructive-foreground";
      case "high":
        return "bg-orange-100 text-orange-900 dark:bg-orange-950 dark:text-orange-200";
      case "medium":
        return "bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200";
      case "low":
        return "bg-emerald-100 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200";
      default:
        return "bg-muted text-muted-foreground";
    }
  };

  const getConfidenceLevel = (score: number) => {
    if (score >= 0.8)
      return { label: "High", color: "text-green-600 dark:text-green-400" };
    if (score >= 0.6)
      return { label: "Medium", color: "text-yellow-600 dark:text-yellow-400" };
    return { label: "Low", color: "text-red-600 dark:text-red-400" };
  };

  if (ticketLoading) {
    return (
      <div className="flex flex-wrap items-center justify-center gap-3 p-8">
        <p role="status">Loading ticket details...</p>
        {onClose && <Button variant="ghost" onClick={onClose}>Close ticket details</Button>}
      </div>
    );
  }

  if (ticketError && !ticket) {
    return (
      <div role="alert" className="space-y-3 p-6 text-center">
        <p>Could not load this ticket. Please try again.</p>
        <Button variant="outline" onClick={() => refetchTicket()}>Retry ticket</Button>
        {onClose && <Button variant="ghost" onClick={onClose}>Close ticket details</Button>}
      </div>
    );
  }

  if (!ticket) {
    return (
      <div className="flex items-center justify-center p-8">
        Ticket not found
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      {/* PROACTIVE: staff see what to do before they ask (idea 5). Fetches itself on open; a
          customer gets nothing here because the route is staff-only, and the card hides silently. */}
      {(role === "agent" || role === "manager" || role === "admin") && (
        <NextBestActionCard
          ticketId={ticketId}
          onAction={(action) => {
            // Jump to the thing to do: the comment box for an answer/follow-up, or the tracker.
            if (action.action === "answer" || action.action === "reply") {
              document.getElementById("comment-box")?.scrollIntoView({ behavior: "smooth", block: "center" });
              document.getElementById("comment-box")?.focus?.();
            }
            if (action.action === "merge" || action.action === "escalate") {
              onClose?.();
            }
          }}
        />
      )}
      {/* Continuity Ledger "Case file": a staff-internal structured case file per ticket. Staff only;
          the API answers 403 for a customer and the card hides silently. */}
      {(role === "agent" || role === "manager" || role === "admin") && (
        <TicketLedgerCard ticketId={ticketId} />
      )}
      {/* Ticket Header */}
      {ticketError && <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-destructive">Could not refresh ticket details.<Button variant="outline" onClick={() => refetchTicket()}>Retry ticket</Button></div>}
      <Card className="bg-card">
        <CardHeader>
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 space-y-2 break-words">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-2xl font-bold">{ticket.ticketNumber}</h2>
                <Badge className={getStatusColor(ticket.status)}>
                  {ticket.status.replace("_", " ")}
                </Badge>
                <Badge className={getPriorityColor(ticket.priority)}>
                  {ticket.priority}
                </Badge>
                {/* Real-time duplicate detection (server/services/tickets/duplicateDetector.ts): the
                    newer report points at the ticket that tracks the same issue. */}
                {typeof (ticket as { duplicateOf?: unknown }).duplicateOf === "string" && (
                  <Badge variant="secondary" title="This ticket is linked to the main ticket for the same issue">
                    Duplicate of {(ticket as { duplicateOf: string }).duplicateOf}
                  </Badge>
                )}
                {/* SLA state for this ticket (server/services/sla/slaService.ts). Hidden when no policy covers it. */}
                <TicketSlaBadge ticketId={ticketId} />
              </div>
              <h3 className="text-lg font-semibold">{ticket.title}</h3>
              <p className="text-muted-foreground">{ticket.description}</p>
            </div>
            {onClose && (
              <Button variant="ghost" size="sm" className="h-10 w-10 shrink-0 p-0" aria-label="Close ticket details" onClick={onClose}>
                <XCircle className="h-4 w-4" />
              </Button>
            )}
          </div>
        </CardHeader>
        <CardContent>
          <div className="grid grid-cols-2 gap-4 text-sm md:grid-cols-3 xl:grid-cols-5">
            <div>
              <p className="text-muted-foreground">Created by</p>
              <p className="font-medium">{ticket.createdByName || "Unknown"}</p>
            </div>
            <div>
              <p className="text-muted-foreground">Created on</p>
              <p className="font-medium">
                {format(new Date(ticket.createdAt), "MMM d, yyyy h:mm a")}
              </p>
            </div>
            <div>
              <p className="text-muted-foreground">Assigned to</p>
              <p className="font-medium">
                {ticket.assigneeName || ticket.teamName || "Unassigned"}
              </p>
            </div>
            <div>
              <p className="text-muted-foreground">Category</p>
              <Badge variant="outline">{ticket.category}</Badge>
            </div>
            <div>
              <p className="text-muted-foreground">Due date</p>
              <p className="font-medium">{ticket.dueDate ? format(new Date(ticket.dueDate), "MMM d, yyyy") : "No due date"}</p>
            </div>
          </div>
          {ticket.tags && ticket.tags.length > 0 && (
            <div className="mt-4 flex items-center gap-2">
              <Tag className="h-4 w-4 text-muted-foreground" />
              {ticket.tags.map((tag: string, index: number) => (
                <Badge key={index} variant="secondary">
                  {tag}
                </Badge>
              ))}
            </div>
          )}
          {ticket.notes && (
            <div className="mt-4">
              <p className="text-sm font-medium mb-1">Additional Notes</p>
              <p className="text-sm whitespace-pre-wrap text-muted-foreground">
                {ticket.notes}
              </p>
            </div>
          )}
        </CardContent>
      </Card>

      <div className="grid grid-cols-1 gap-5 xl:grid-cols-3">
        {/* Attachments */}
        <Card className="min-w-0 bg-card">
          <CardHeader>
            <CardTitle>
              <div className="flex items-center gap-1">
                <FileIcon className="h-5 w-5" />
                <p className="text-xl"> Attachments</p>
              </div>
            </CardTitle>
            {canUploadAttachment && (
              <div>
                <input
                  id={`ticket-file-upload-${ticketId}`}
                  aria-label="Ticket attachment"
                  type="file"
                  className="hidden"
                  onChange={handleFileUpload}
                  disabled={addAttachmentMutation.isPending}
                />
                <Button
                  size="sm"
                  onClick={() =>
                    document.getElementById(`ticket-file-upload-${ticketId}`)?.click()
                  }
                  disabled={addAttachmentMutation.isPending}
                >
                  {addAttachmentMutation.isPending ? (
                    <>
                      <Spinner size="sm" className="mr-2" />
                      Uploading...
                    </>
                  ) : (
                    "Upload"
                  )}
                </Button>
              </div>
            )}
          </CardHeader>
          <CardContent>
            {attachmentsLoading ? (
              <div className="text-sm text-muted-foreground">
                Loading attachments...
              </div>
            ) : attachmentsError ? (
              <div role="alert" className="space-y-2 text-sm text-destructive">
                Failed to load attachments. Please try again.
                <Button variant="outline" className="block" onClick={() => refetchAttachments()}>Retry attachments</Button>
              </div>
            ) : attachments &&
              Array.isArray(attachments) &&
              attachments.length > 0 ? (
              <div className="space-y-3">
                {attachments.map((attachment: any) => (
                  <div
                    key={attachment.id}
                    className="flex flex-wrap items-center justify-between gap-3 border rounded-lg p-3"
                  >
                    <div className="flex min-w-0 items-center gap-3 break-all">
                      <FileText className="h-4 w-4 text-muted-foreground" />
                      <div>
                        <div className="text-sm font-medium">
                          {attachment.fileName}
                        </div>
                        <div className="text-xs text-muted-foreground">
                          {(attachment.fileSize / 1024).toFixed(2)} KB
                        </div>
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() =>
                          handleDownloadAttachment(
                            attachment.fileUrl,
                            attachment.fileName,
                            attachment.id
                          )
                        }
                      >
                        Download
                      </Button>
                      {canDeleteAttachment && (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() =>
                            deleteAttachmentMutation.mutate(attachment.id)
                          }
                          disabled={deleteAttachmentMutation.isPending}
                        >
                          Delete
                        </Button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="text-sm text-muted-foreground">
                No attachments yet
              </div>
            )}
          </CardContent>
        </Card>
        {/* Conversation */}
        <Card className="min-w-0 bg-card xl:col-span-2">
          <CardHeader>
            <CardTitle>
              <div className="flex items-center gap-1">
                <MessageSquare className="h-5 w-5" />
                <p className="text-xl"> Conversation</p>
              </div>
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="space-y-4">
              {commentsError && <div role="alert" className="space-y-2 text-sm text-destructive"><p>Could not load comments.</p><Button variant="outline" onClick={() => refetchComments()}>Retry comments</Button></div>}
              {commentsLoading ? (
                <div className="text-center py-4 text-muted-foreground">
                  Loading comments...
                </div>
              ) : comments && comments.length > 0 ? (
                comments.map((comment: any) => (
                  <CommentItem key={comment.id} comment={comment} />
                ))
              ) : !commentsError ? (
                <div className="text-center py-4 text-muted-foreground">
                  No comments yet
                </div>
              ) : null}
            </div>
            <Separator className="my-4" />
            <form onSubmit={handleSubmitComment} className="space-y-4">
              <Textarea
                id="comment-box"
                aria-label="Add a comment"
                placeholder="Add a comment..."
                value={comment}
                onChange={(e) => setComment(e.target.value)}
                className="min-h-[100px]"
              />
              <div className="flex justify-end">
                <Button
                  type="submit"
                  disabled={addComment.isPending || !comment.trim()}
                >
                  <Send className="h-4 w-4 mr-2" />
                  Send Comment
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>
      </div>

      {/* Customer confirmation: a resolved ticket waits for its creator's answer before closing */}
      {role === "customer" &&
        ticket?.status === "resolved" &&
        ticket?.createdBy === user?.id && (
          <Card className="border-primary/30 bg-card">
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <CheckCircle className="h-5 w-5 text-primary" />
                Did this solve your problem?
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              <p className="text-sm text-muted-foreground">
                The assistant posted a suggested answer on this ticket. Confirming closes it;
                if it is still broken, the team picks it up again.
              </p>
              <div className="flex gap-3">
                <Button
                  onClick={() => confirmResolution.mutate(true)}
                  disabled={confirmResolution.isPending}
                >
                  <CheckCircle className="h-4 w-4 mr-2" />
                  Yes, it is solved — close
                </Button>
                <Button
                  variant="outline"
                  onClick={() => confirmResolution.mutate(false)}
                  disabled={confirmResolution.isPending}
                >
                  No, still broken
                </Button>
              </div>
            </CardContent>
          </Card>
        )}

      {/* The customer's view of the AI answer, with the confidence it was given */}
      {aiResponse && role === "customer" && aiResponse.aiResponse && (
        <Card className="border-primary/20 bg-card">
          <CardHeader>
            <div className="flex items-center justify-between gap-4">
              <CardTitle className="flex items-center gap-2">
                <Brain className="h-5 w-5 text-primary" />
                Assistant's answer
              </CardTitle>
              <div className="flex items-center gap-2">
                <span className="text-sm">Confidence:</span>
                <span
                  className={cn(
                    "font-medium",
                    getConfidenceLevel(Number(aiResponse?.confidenceScore ?? 0)).color
                  )}
                >
                  {(Number(aiResponse?.confidenceScore ?? 0) * 100).toFixed(0)}%
                </span>
                <Progress
                  value={Number(aiResponse?.confidenceScore ?? 0) * 100}
                  className="w-24"
                />
              </div>
            </div>
          </CardHeader>
          <CardContent>
            <div className="p-4 bg-muted rounded-lg">
              <p className="whitespace-pre-wrap">{aiResponse.aiResponse}</p>
            </div>
          </CardContent>
        </Card>
      )}

      {/* AI Response Section */}
      {aiResponse && !aiResponse.wasApplied && role && role !== "customer" && (
        <Card className="border-primary/20 bg-card">
          <CardHeader>
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Brain className="h-5 w-5 text-primary" />
                <CardTitle>AI-Generated Response</CardTitle>
              </div>
              <div className="flex items-center gap-4">
                <div className="flex items-center gap-2">
                  <Sparkles className="h-4 w-4 text-muted-foreground" />
                  <span className="text-sm">Confidence:</span>
                  <span
                    className={cn(
                      "font-medium",
                      getConfidenceLevel(
                        Number(aiResponse?.confidenceScore ?? 0)
                      ).color
                    )}
                  >
                    {
                      getConfidenceLevel(
                        Number(aiResponse?.confidenceScore ?? 0)
                      ).label
                    }{" "}
                    (
                    {(Number(aiResponse?.confidenceScore ?? 0) * 100).toFixed(
                      0
                    )}
                    %)
                  </span>
                </div>
                <Progress
                  value={Number(aiResponse?.confidenceScore ?? 0) * 100}
                  className="w-24"
                />
              </div>
            </div>
          </CardHeader>
          <CardContent>
            <Alert className="mb-4">
              <AlertTriangle className="h-4 w-4" />
              <AlertTitle>AI-Generated Content</AlertTitle>
              <AlertDescription>
                This response was automatically generated by AI with{" "}
                {(Number(aiResponse?.confidenceScore ?? 0) * 100).toFixed(0)}%
                confidence. Please review before applying.
                <span className="block mt-1 text-xs text-muted-foreground">
                  Responded by:{" "}
                  {aiResponse?.respondedByName ||
                    (aiResponse?.respondedBy === "system" ||
                    !aiResponse?.respondedBy
                      ? "System"
                      : "Unknown")}
                </span>
              </AlertDescription>
            </Alert>
            <div className="space-y-4">
              <div className="p-4 bg-muted rounded-lg">
                <p className="whitespace-pre-wrap">{aiResponse?.aiResponse}</p>
              </div>
              {Array.isArray(aiResponse?.suggestedArticles) &&
                aiResponse.suggestedArticles.length > 0 && (
                  <div>
                    <p className="text-sm font-medium mb-2">
                      Related Knowledge Articles:
                    </p>
                    <div className="space-y-2">
                      {aiResponse.suggestedArticles.map((articleId: number) => (
                        <div
                          key={articleId}
                          className="flex items-center gap-2 text-sm"
                        >
                          <FileText className="h-4 w-4 text-muted-foreground" />
                          <a
                            href={`/knowledge/${articleId}`}
                            className="text-primary hover:underline"
                          >
                            Knowledge Article #{articleId}
                          </a>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              <div className="flex items-center justify-between mt-4">
                <Button
                  onClick={() => applyAIResponse.mutate()}
                  disabled={applyAIResponse.isPending}
                >
                  <CheckCircle className="h-4 w-4 mr-2" />
                  Apply Response
                </Button>
                <AiResponseFeedback
                  responseId={aiResponse.id}
                  ticketId={ticketId}
                  feedbackType="auto_response"
                />
              </div>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Activity History */}
      {Array.isArray(history) && history.length > 0 && (
        <Card className="bg-card">
          <CardHeader>
            <div className="flex items-center gap-2">
              <Clock className="h-5 w-5" />
              <CardTitle>Activity History</CardTitle>
            </div>
          </CardHeader>
          <CardContent>
            <div className="space-y-2">
              {history.map((item) => (
                <div key={item.id} className="flex items-start gap-2 text-sm">
                  <div className="w-2 h-2 rounded-full bg-primary mt-1.5" />
                  <div className="flex-1">
                    <span className="font-medium">
                      {item.user?.firstName} {item.user?.lastName}
                    </span>
                    <span className="text-muted-foreground">
                      {" "}
                      {describeHistoryItem(item)}
                    </span>
                    <div className="text-xs text-muted-foreground">
                      {format(new Date(item.createdAt), "MMM d, yyyy h:mm a")}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
